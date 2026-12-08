/* tslint:disable */
/* eslint-disable */

/**
 * One DM device: its identity, prekeys and sessions.
 */
export class Device {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Trusts a new identity key for `did`: the user accepted the changed
     * safety number (design §6). Sending to `did` is refused until then.
     */
    acceptIdentity(did: string, identity_key: Uint8Array): void;
    /**
     * Decrypts a sealed-sender envelope for this device, checking the
     * sender certificate against `trust_root` at `now_ms`, and returns a
     * `Received` as JSON.
     */
    decrypt(envelope: Uint8Array, trust_root: Uint8Array, now_ms: number): string;
    /**
     * Forgets the session with a device (removed, or to start over).
     */
    deleteSession(did: string, device_id: number): void;
    /**
     * Encrypts `plaintext` for one device of `did` as a sealed-sender
     * envelope, padded first. `sender_cert` is this device's certificate
     * from `getSenderCertificate`.
     */
    encrypt(did: string, device_id: number, sender_cert: Uint8Array, plaintext: Uint8Array, now_ms: number): Uint8Array;
    /**
     * Whether there's a session with that device of `did`.
     */
    hasSession(did: string, device_id: number): boolean;
    /**
     * The account identity public key (0x05 ‖ key).
     */
    identityKey(): Uint8Array;
    /**
     * A new device of `did`, with the account identity key pair and a
     * registration id. Its device id comes from `putDevice` (`setDeviceId`).
     */
    constructor(did: string, identity: Uint8Array, registration_id: number);
    /**
     * A new Kyber (ML-KEM-1024) prekey, kept, and its public part, as
     * `DMSignedKey` JSON. `last_resort` marks the key `putDevice` carries,
     * which is reused until it's replaced; the others are one-time keys.
     */
    newKyberPreKey(key_id: number, last_resort: boolean, now_ms: number): string;
    /**
     * `count` new one-time EC prekeys from `first_id`, kept, and their
     * public parts, as a JSON list of `DMPreKey`.
     */
    newPreKeys(first_id: number, count: number): string;
    /**
     * A new signed prekey, kept, and its public part, as `DMSignedKey` JSON.
     */
    newSignedPreKey(key_id: number, now_ms: number): string;
    /**
     * Starts a session with one device of `did` from its bundle (JSON, a
     * `DMBundle`) and the account identity key `getBundles` returned.
     * libsignal checks the bundle's signatures against that key, and
     * refuses a key other than the one already trusted for `did`.
     */
    processBundle(did: string, identity_key: Uint8Array, bundle: string, now_ms: number): void;
    /**
     * Removes a Kyber prekey: a replaced last-resort key (with the base
     * keys it has seen), or a one-time key the PDS no longer offers.
     */
    removeKyberPreKey(key_id: number): boolean;
    /**
     * Removes a signed prekey, once a newer one has been registered and
     * the old one's grace period is over (rotation).
     */
    removeSignedPreKey(key_id: number): boolean;
    /**
     * A device from its snapshot.
     */
    static restore(snapshot: string): Device;
    setDeviceId(device_id: number): void;
    /**
     * The identity key's XEdDSA signature over `message`: `putDevice`'s
     * `identityProof`, over `proofMessage(...)`.
     */
    sign(message: Uint8Array): Uint8Array;
    /**
     * The device's whole state, as JSON. It holds private keys: the webui
     * keeps it on this device only.
     */
    snapshot(): string;
    /**
     * The identity key trusted for `did`, if any. For the own DID, the
     * account's own key.
     */
    trustedIdentity(did: string): Uint8Array | undefined;
    readonly deviceId: number | undefined;
    readonly registrationId: number;
}

/**
 * A new account identity key pair, serialized (libsignal's
 * `IdentityKeyPair`).
 */
export function generateIdentity(): Uint8Array;

/**
 * A registration id for a new device, in libsignal's 14-bit range.
 */
export function generateRegistrationId(): number;

/**
 * The longest plaintext a message can carry.
 */
export function maxPlaintextBytes(): number;

/**
 * topics-api `DMPaddedLen`, the same function (its test table is pinned in
 * tests.rs).
 */
export function paddedLen(n: number): number;

/**
 * The proof message for a `putDevice` request. `proof_time` is in Unix
 * seconds; `update` is set when the request carries device auth, `reset`
 * when it resets the identity.
 */
export function proofMessage(did: string, registration_id: number, signed_key_id: number, signed_public: Uint8Array, kyber_key_id: number, kyber_public: Uint8Array, proof_time: number, update: boolean, reset: boolean): Uint8Array;

/**
 * The safety number of a conversation: libsignal's fingerprint over the
 * two account identity keys, each with its DID as the stable id (design
 * §5). It's the same string on both sides.
 */
export function safetyNumber(local_did: string, local_identity: Uint8Array, remote_did: string, remote_identity: Uint8Array): string;

/**
 * The sender UUID of a DID: UUIDv5 of the DID in the sender namespace.
 */
export function senderUuid(did: string): string;

/**
 * Checks a sender certificate against the trust root (the PDS issues them
 * with `getSenderCertificate`) and returns what it says, as JSON.
 */
export function verifySenderCertificate(cert: Uint8Array, trust_root: Uint8Array, now_ms: number): string;

/**
 * Whether `signature` is `public_key`'s XEdDSA signature over `message`:
 * how the PDS checks a device's prekey signatures and identity proof, and
 * how a client checks a peer's.
 */
export function verifySignature(public_key: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_device_free: (a: number, b: number) => void;
    readonly device_acceptIdentity: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly device_decrypt: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly device_deleteSession: (a: number, b: number, c: number, d: number) => [number, number];
    readonly device_deviceId: (a: number) => number;
    readonly device_encrypt: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly device_hasSession: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly device_identityKey: (a: number) => [number, number, number, number];
    readonly device_new: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly device_newKyberPreKey: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly device_newPreKeys: (a: number, b: number, c: number) => [number, number, number, number];
    readonly device_newSignedPreKey: (a: number, b: number, c: number) => [number, number, number, number];
    readonly device_processBundle: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly device_registrationId: (a: number) => number;
    readonly device_removeKyberPreKey: (a: number, b: number) => number;
    readonly device_removeSignedPreKey: (a: number, b: number) => number;
    readonly device_restore: (a: number, b: number) => [number, number, number];
    readonly device_setDeviceId: (a: number, b: number) => [number, number];
    readonly device_sign: (a: number, b: number, c: number) => [number, number, number, number];
    readonly device_snapshot: (a: number) => [number, number, number, number];
    readonly device_trustedIdentity: (a: number, b: number, c: number) => [number, number];
    readonly generateIdentity: () => [number, number];
    readonly paddedLen: (a: number) => number;
    readonly proofMessage: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly safetyNumber: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly senderUuid: (a: number, b: number) => [number, number];
    readonly verifySenderCertificate: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly verifySignature: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly maxPlaintextBytes: () => number;
    readonly generateRegistrationId: () => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
