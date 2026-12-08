// Passkeys / WebAuthn (vibe-topics #147). The browser runs the ceremony via
// navigator.credentials; the BFF doors (/api/auth/passkey/*) proxy the PDS,
// which verifies with go-webauthn. Binary fields cross the wire as base64url
// in the standard WebAuthn JSON serialization — these helpers convert.
import { api, APIError } from '../api'

// ---------- base64url ----------

export function b64urlDecode(s: string): ArrayBuffer {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i)
  return out.buffer
}

export function b64urlEncode(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// ---------- support ----------

// passkeysSupported reports whether this browser can do WebAuthn at all.
export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential
}

// ---------- wire shapes ----------

interface CredentialDescriptorJSON {
  type: string
  id: string // base64url
  transports?: string[]
}

interface CreationOptionsJSON {
  publicKey: {
    challenge: string
    rp: { id?: string; name: string }
    user: { id: string; name: string; displayName: string }
    pubKeyCredParams: { type: string; alg: number }[]
    timeout?: number
    excludeCredentials?: CredentialDescriptorJSON[]
    authenticatorSelection?: Record<string, unknown>
    attestation?: string
  }
}

interface RequestOptionsJSON {
  publicKey: {
    challenge: string
    timeout?: number
    rpId?: string
    allowCredentials?: CredentialDescriptorJSON[]
    userVerification?: string
  }
}

export interface PasskeyInfo {
  id: string
  name: string
  createdAt: string
  lastUsedAt?: string
}

// PASSKEY_NAME_MAX mirrors atproto.PasskeyNameMaxLen (the PDS enforces it);
// used for maxLength so an over-long name never reaches the wire.
export const PASSKEY_NAME_MAX = 64

// ---------- conversion ----------

function toRequestOptions(j: RequestOptionsJSON): PublicKeyCredentialRequestOptions {
  const pk = j.publicKey
  return {
    challenge: b64urlDecode(pk.challenge),
    timeout: pk.timeout,
    rpId: pk.rpId,
    allowCredentials: (pk.allowCredentials ?? []).map((c) => ({
      type: c.type as PublicKeyCredentialType,
      id: b64urlDecode(c.id),
      transports: c.transports as AuthenticatorTransport[],
    })),
    userVerification: pk.userVerification as UserVerificationRequirement | undefined,
  }
}

function toCreationOptions(j: CreationOptionsJSON): PublicKeyCredentialCreationOptions {
  const pk = j.publicKey
  return {
    challenge: b64urlDecode(pk.challenge),
    rp: { id: pk.rp.id, name: pk.rp.name },
    user: {
      id: b64urlDecode(pk.user.id),
      name: pk.user.name,
      displayName: pk.user.displayName,
    },
    pubKeyCredParams: pk.pubKeyCredParams.map((p) => ({
      type: p.type as PublicKeyCredentialType,
      alg: p.alg as COSEAlgorithmIdentifier,
    })),
    timeout: pk.timeout,
    excludeCredentials: (pk.excludeCredentials ?? []).map((c) => ({
      type: c.type as PublicKeyCredentialType,
      id: b64urlDecode(c.id),
      transports: c.transports as AuthenticatorTransport[],
    })),
    authenticatorSelection: pk.authenticatorSelection as AuthenticatorSelectionCriteria | undefined,
    attestation: pk.attestation as AttestationConveyancePreference | undefined,
  }
}

function serializeCredential(cred: PublicKeyCredential): Record<string, unknown> {
  const resp = cred.response
  if (resp instanceof AuthenticatorAttestationResponse) {
    return {
      id: cred.id,
      rawId: b64urlEncode(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: b64urlEncode(resp.clientDataJSON),
        attestationObject: b64urlEncode(resp.attestationObject),
      },
      clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment,
    }
  }
  const a = resp as AuthenticatorAssertionResponse
  return {
    id: cred.id,
    rawId: b64urlEncode(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: b64urlEncode(a.clientDataJSON),
      authenticatorData: b64urlEncode(a.authenticatorData),
      signature: b64urlEncode(a.signature),
      userHandle: a.userHandle ? b64urlEncode(a.userHandle) : null,
    },
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment,
  }
}

// ---------- ceremonies ----------

export interface PasskeySession {
  did: string
  handle: string
  accessJwt: string
}

// passkeyLogin runs the discoverable login ceremony: no username — the
// authenticator picks the credential. Resolves with the session body (same
// shape as password login; the refresh token is already in the BFF's
// HttpOnly cookie, so it is not in the body).
export async function passkeyLogin(): Promise<PasskeySession> {
  const options = await api<RequestOptionsJSON>('/api/auth/passkey/login-options', { method: 'POST', body: '{}' })
  const cred = (await navigator.credentials.get({
    publicKey: toRequestOptions(options),
    mediation: 'optional',
  })) as PublicKeyCredential | null
  if (!cred) throw new APIError(0, 'cancelled')
  const res = await api<PasskeySession & { access_token?: string }>('/api/auth/passkey/login', {
    method: 'POST',
    body: JSON.stringify({ credential: serializeCredential(cred) }),
  })
  return { did: res.did, handle: res.handle, accessJwt: res.accessJwt || res.access_token || '' }
}

// passkeyRegister runs the registration ceremony for the signed-in account
// and returns the stored credential's info.
export async function passkeyRegister(name: string): Promise<PasskeyInfo> {
  const options = await api<CreationOptionsJSON>('/api/auth/passkey/register-options', { method: 'POST', body: '{}' })
  const cred = (await navigator.credentials.create({
    publicKey: toCreationOptions(options),
  })) as PublicKeyCredential | null
  if (!cred) throw new APIError(0, 'cancelled')
  const res = await api<{ passkey: PasskeyInfo }>('/api/auth/passkey/register', {
    method: 'POST',
    body: JSON.stringify({ name, credential: serializeCredential(cred) }),
  })
  return res.passkey
}

// ---------- management ----------

export async function listPasskeys(): Promise<PasskeyInfo[]> {
  const res = await api<{ passkeys: PasskeyInfo[] }>('/api/auth/passkeys')
  return res.passkeys ?? []
}

export async function renamePasskey(id: string, name: string): Promise<void> {
  await api('/api/auth/passkey/rename', { method: 'POST', body: JSON.stringify({ id, name }) })
}

export async function deletePasskey(id: string): Promise<void> {
  await api('/api/auth/passkey/delete', { method: 'POST', body: JSON.stringify({ id }) })
}
