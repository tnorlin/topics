//! The webui's end-to-end encrypted DM bridge (vibe-topics #155): a thin
//! wasm-bindgen layer over libsignal's `libsignal-protocol` crate.
//!
//! What it adds to libsignal, and nothing more:
//! - **Stores** for one device (identity, sessions, prekeys), kept in
//!   memory and saved and restored as one JSON snapshot. The webui
//!   persists the snapshot (IndexedDB, part 2).
//! - **Trust per account, not per device:** an account has one identity
//!   key, shared by its devices (design §5, R1 M1), so a new device of a
//!   known contact must present the key already trusted for that contact.
//!   A changed key isn't trusted, and libsignal then refuses to encrypt
//!   until the user accepts it (`accept_identity`).
//! - **Padding** before encryption (design §5, R1 M2), to
//!   `DMPaddedLen(n + 1)` with a `0x80` end marker.
//! - **The wire formats the PDS checks:** `DMDeviceProofMessage` and the
//!   sender UUID of a DID (topics-api `pkg/atproto`, topics-pds
//!   `internal/dm`).
//!
//! libsignal calls that read the system clock or start threads aren't
//! used: `SystemTime::now()` panics on `wasm32-unknown-unknown`, so every
//! time comes from JavaScript (`now_ms`), and sealed sender is encrypted
//! per device, never with the multi-recipient call (which uses rayon).

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures::executor::block_on;
use libsignal_protocol::*;
use rand::rngs::OsRng;
use rand::{CryptoRng, Rng, TryRngCore};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

mod padding;
mod proof;

pub use padding::{max_plaintext_bytes, pad, padded_len, unpad};
pub use proof::{proof_bytes, proof_message};

/// The namespace of sender UUIDs: UUIDv5(URL, "https://topicsapp.eu/dm/sender"),
/// as topics-pds `dm.SenderUUID` derives them.
const SENDER_UUID_NAMESPACE: uuid::Uuid = uuid::uuid!("f79ed2ad-31b3-55a5-8623-d944f980f184");

/// The safety number's version and iteration count: libsignal's (and
/// Signal's) current ones.
const FINGERPRINT_VERSION: u32 = 2;
const FINGERPRINT_ITERATIONS: u32 = 5200;

/// The snapshot format version.
const SNAPSHOT_VERSION: u32 = 1;

/// libsignal results by default; `Result<T, JsError>` for the JS API.
type Result<T, E = SignalProtocolError> = std::result::Result<T, E>;
type Error = Box<dyn std::error::Error>;
type Res<T> = std::result::Result<T, Error>;

fn js(e: Error) -> JsError {
    JsError::new(&e.to_string())
}

fn at(ms: f64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_millis(ms.max(0.0) as u64)
}

fn ts(ms: f64) -> Timestamp {
    Timestamp::from_epoch_millis(ms.max(0.0) as u64)
}

fn rng() -> impl Rng + CryptoRng {
    OsRng.unwrap_err()
}

fn device(id: u32) -> Res<DeviceId> {
    let n = u8::try_from(id).map_err(|_| "device id out of range")?;
    Ok(DeviceId::new(n).map_err(|_| "device id out of range")?)
}

/// The libsignal address of a DID's device: the sender UUID of the DID,
/// which is what a sealed-sender certificate names.
fn address(did: &str, device_id: u32) -> Res<ProtocolAddress> {
    Ok(ProtocolAddress::new(sender_uuid(did), device(device_id)?))
}

/// The sender UUID of a DID: UUIDv5 of the DID in the sender namespace.
#[wasm_bindgen(js_name = senderUuid)]
pub fn sender_uuid(did: &str) -> String {
    uuid::Uuid::new_v5(&SENDER_UUID_NAMESPACE, did.as_bytes()).to_string()
}

/// A new account identity key pair, serialized (libsignal's
/// `IdentityKeyPair`).
#[wasm_bindgen(js_name = generateIdentity)]
pub fn generate_identity() -> Vec<u8> {
    IdentityKeyPair::generate(&mut rng()).serialize().into_vec()
}

/// A registration id for a new device, in libsignal's 14-bit range.
#[wasm_bindgen(js_name = generateRegistrationId)]
pub fn generate_registration_id() -> u32 {
    rng().random_range(1..=16380)
}

/// The safety number of a conversation: libsignal's fingerprint over the
/// two account identity keys, each with its DID as the stable id (design
/// §5). It's the same string on both sides.
#[wasm_bindgen(js_name = safetyNumber)]
pub fn safety_number(local_did: &str, local_identity: &[u8], remote_did: &str, remote_identity: &[u8]) -> Result<String, JsError> {
    (|| -> Res<String> {
        let local = IdentityKey::decode(local_identity)?;
        let remote = IdentityKey::decode(remote_identity)?;
        let fp = Fingerprint::new(
            FINGERPRINT_VERSION,
            FINGERPRINT_ITERATIONS,
            local_did.as_bytes(),
            &local,
            remote_did.as_bytes(),
            &remote,
        )
        .map_err(|e| format!("{e:?}"))?;
        Ok(fp.display_string().map_err(|e| format!("{e:?}"))?)
    })()
    .map_err(js)
}

/// Whether `signature` is `public_key`'s XEdDSA signature over `message`:
/// how the PDS checks a device's prekey signatures and identity proof, and
/// how a client checks a peer's.
#[wasm_bindgen(js_name = verifySignature)]
pub fn verify_signature(public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    PublicKey::deserialize(public_key).is_ok_and(|k| k.verify_signature(message, signature))
}

/// What a sealed-sender certificate says, once it verifies against the
/// trust root at `now_ms`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    pub sender_uuid: String,
    pub device_id: u32,
    pub identity_key: String,
    pub server_key_id: u32,
    pub expires_ms: u64,
}

/// Checks a sender certificate against the trust root (the PDS issues them
/// with `getSenderCertificate`) and returns what it says, as JSON.
#[wasm_bindgen(js_name = verifySenderCertificate)]
pub fn verify_sender_certificate(cert: &[u8], trust_root: &[u8], now_ms: f64) -> Result<String, JsError> {
    (|| -> Res<String> {
        let cert = SenderCertificate::deserialize(cert)?;
        let root = PublicKey::deserialize(trust_root)?;
        if !cert.validate(&root, ts(now_ms))? {
            return Err("the sender certificate doesn't verify against the trust root, or has expired".into());
        }
        Ok(serde_json::to_string(&cert_info(&cert)?)?)
    })()
    .map_err(js)
}

fn cert_info(cert: &SenderCertificate) -> Res<CertInfo> {
    Ok(CertInfo {
        sender_uuid: cert.sender_uuid()?.to_owned(),
        device_id: u32::from(cert.sender_device_id()?),
        identity_key: B64.encode(cert.key()?.serialize()),
        server_key_id: cert.signer()?.key_id()?,
        expires_ms: cert.expiration()?.epoch_millis(),
    })
}

/// Bytes as base64 in JSON, as the PDS's API carries them.
mod b64 {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&STANDARD.encode(v))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let s = String::deserialize(d)?;
        STANDARD.decode(s).map_err(serde::de::Error::custom)
    }
}

/// A signed prekey, or a Kyber prekey, for `putDevice` and
/// `uploadPrekeys` (topics-api `DMSignedKey`).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedKey {
    pub key_id: u32,
    #[serde(with = "b64")]
    pub public_key: Vec<u8>,
    #[serde(with = "b64")]
    pub signature: Vec<u8>,
}

/// A one-time EC prekey (topics-api `DMPreKey`).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreKey {
    pub key_id: u32,
    #[serde(with = "b64")]
    pub public_key: Vec<u8>,
}

/// One device's bundle from `getBundles` (topics-api `DMBundle`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    pub device_id: u32,
    pub registration_id: u32,
    pub signed_pre_key: SignedKey,
    pub pre_key: Option<PreKey>,
    pub kyber_pre_key: SignedKey,
}

/// A decrypted message: who sent it (the sender UUID, which the webui maps
/// back to a DID through its contacts), from which device, under which
/// server key (for the client's key-id floor, #69 R1 K1), and the
/// unpadded plaintext.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Received {
    pub sender_uuid: String,
    pub device_id: u32,
    pub server_key_id: u32,
    #[serde(with = "b64")]
    pub plaintext: Vec<u8>,
}

/// A Kyber prekey record, whether it's the last-resort key, and for a
/// last-resort key the base keys already used with it (replay check).
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KyberEntry {
    #[serde(with = "b64")]
    record: Vec<u8>,
    last_resort: bool,
    /// (signed prekey id, base key) pairs seen with this key.
    seen: Vec<(u32, String)>,
}

/// The whole state of one device, as JSON. Records are libsignal's own
/// serializations, base64; maps are ordered, so equal state gives equal
/// snapshots.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    version: u32,
    did: String,
    device_id: Option<u32>,
    // Not #[serde(flatten)]: flattening turns the u32 map keys into
    // strings, which then don't deserialize back.
    identity: Identities,
    sessions: Sessions,
    pre_keys: PreKeys,
    signed_pre_keys: SignedPreKeys,
    kyber_pre_keys: KyberPreKeys,
}

fn addr_key(a: &ProtocolAddress) -> String {
    format!("{}.{}", a.name(), u32::from(a.device_id()))
}

fn dec(s: &str) -> Result<Vec<u8>> {
    B64.decode(s).map_err(|_| SignalProtocolError::InvalidArgument("bad base64 in the store".into()))
}

/// The identity store: this device's key pair, and the identity key
/// trusted per contact. Trust is per account (the sender UUID), not per
/// device: an account has one identity key, shared by its devices.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identities {
    #[serde(with = "b64")]
    identity: Vec<u8>,
    registration_id: u32,
    /// Trusted identity key per contact (sender UUID), base64. Never the
    /// own account: that one is pinned to `pair` (#75 R1 S1).
    identities: BTreeMap<String, String>,
    #[serde(skip)]
    pair: Option<IdentityKeyPair>,
    /// The own account's sender UUID, from the snapshot's DID.
    #[serde(skip)]
    own: String,
}

impl Identities {
    fn pair(&self) -> Result<IdentityKeyPair> {
        self.pair.ok_or_else(|| SignalProtocolError::InvalidState("identity", "not loaded".into()))
    }

    /// Whether `address` is one of the own account's devices. Their
    /// identity is the account's own key, never a key first seen in a
    /// bundle or message: the server can't make the account's other
    /// devices, and so its self-copies, go to a key it chose.
    fn is_own(&self, address: &ProtocolAddress) -> bool {
        address.name() == self.own
    }
}

#[async_trait(?Send)]
impl IdentityKeyStore for Identities {
    async fn get_identity_key_pair(&self) -> Result<IdentityKeyPair> {
        self.pair()
    }

    async fn get_local_registration_id(&self) -> Result<u32> {
        Ok(self.registration_id)
    }

    async fn save_identity(&mut self, address: &ProtocolAddress, identity: &IdentityKey) -> Result<IdentityChange> {
        if self.is_own(address) {
            // Only ever the own key (is_trusted_identity ran first): store
            // nothing, refuse anything else.
            return if identity == self.pair()?.identity_key() {
                Ok(IdentityChange::NewOrUnchanged)
            } else {
                Err(SignalProtocolError::UntrustedIdentity(address.clone()))
            };
        }
        let key = B64.encode(identity.serialize());
        match self.identities.insert(address.name().to_owned(), key.clone()) {
            Some(old) if old != key => Ok(IdentityChange::ReplacedExisting),
            _ => Ok(IdentityChange::NewOrUnchanged),
        }
    }

    // The own account: only its own key. Contacts: trust on first use, per
    // account; every device of a contact must present the identity key
    // already trusted for that contact.
    async fn is_trusted_identity(&self, address: &ProtocolAddress, identity: &IdentityKey, _direction: Direction) -> Result<bool> {
        if self.is_own(address) {
            return Ok(identity == self.pair()?.identity_key());
        }
        Ok(match self.identities.get(address.name()) {
            None => true,
            Some(k) => *k == B64.encode(identity.serialize()),
        })
    }

    async fn get_identity(&self, address: &ProtocolAddress) -> Result<Option<IdentityKey>> {
        if self.is_own(address) {
            return Ok(Some(*self.pair()?.identity_key()));
        }
        match self.identities.get(address.name()) {
            None => Ok(None),
            Some(k) => Ok(Some(IdentityKey::decode(&dec(k)?)?)),
        }
    }
}

/// Sessions per address, "uuid.device".
#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
struct Sessions {
    sessions: BTreeMap<String, String>,
}

#[async_trait(?Send)]
impl SessionStore for Sessions {
    async fn load_session(&self, address: &ProtocolAddress) -> Result<Option<SessionRecord>> {
        match self.sessions.get(&addr_key(address)) {
            None => Ok(None),
            Some(r) => Ok(Some(SessionRecord::deserialize(&dec(r)?)?)),
        }
    }

    async fn store_session(&mut self, address: &ProtocolAddress, record: &SessionRecord) -> Result<()> {
        self.sessions.insert(addr_key(address), B64.encode(record.serialize()?));
        Ok(())
    }
}

/// One-time EC prekeys.
#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
struct PreKeys {
    pre_keys: BTreeMap<u32, String>,
}

#[async_trait(?Send)]
impl PreKeyStore for PreKeys {
    async fn get_pre_key(&self, id: PreKeyId) -> Result<PreKeyRecord> {
        let r = self.pre_keys.get(&u32::from(id)).ok_or(SignalProtocolError::InvalidPreKeyId)?;
        PreKeyRecord::deserialize(&dec(r)?)
    }

    async fn save_pre_key(&mut self, id: PreKeyId, record: &PreKeyRecord) -> Result<()> {
        self.pre_keys.insert(u32::from(id), B64.encode(record.serialize()?));
        Ok(())
    }

    async fn remove_pre_key(&mut self, id: PreKeyId) -> Result<()> {
        self.pre_keys.remove(&u32::from(id));
        Ok(())
    }
}

/// Signed prekeys.
#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
struct SignedPreKeys {
    signed_pre_keys: BTreeMap<u32, String>,
}

#[async_trait(?Send)]
impl SignedPreKeyStore for SignedPreKeys {
    async fn get_signed_pre_key(&self, id: SignedPreKeyId) -> Result<SignedPreKeyRecord> {
        let r = self.signed_pre_keys.get(&u32::from(id)).ok_or(SignalProtocolError::InvalidSignedPreKeyId)?;
        SignedPreKeyRecord::deserialize(&dec(r)?)
    }

    async fn save_signed_pre_key(&mut self, id: SignedPreKeyId, record: &SignedPreKeyRecord) -> Result<()> {
        self.signed_pre_keys.insert(u32::from(id), B64.encode(record.serialize()?));
        Ok(())
    }
}

/// Kyber (ML-KEM-1024) prekeys: one-time ones and the last-resort key.
#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
struct KyberPreKeys {
    kyber_pre_keys: BTreeMap<u32, KyberEntry>,
}

#[async_trait(?Send)]
impl KyberPreKeyStore for KyberPreKeys {
    async fn get_kyber_pre_key(&self, id: KyberPreKeyId) -> Result<KyberPreKeyRecord> {
        let e = self.kyber_pre_keys.get(&u32::from(id)).ok_or(SignalProtocolError::InvalidKyberPreKeyId)?;
        KyberPreKeyRecord::deserialize(&e.record)
    }

    async fn save_kyber_pre_key(&mut self, id: KyberPreKeyId, record: &KyberPreKeyRecord) -> Result<()> {
        let last_resort = self.kyber_pre_keys.get(&u32::from(id)).is_some_and(|e| e.last_resort);
        self.kyber_pre_keys.insert(u32::from(id), KyberEntry { record: record.serialize()?, last_resort, seen: vec![] });
        Ok(())
    }

    // A one-time Kyber prekey is used once and deleted. The last-resort key
    // stays, and refuses a base key it has already seen with the same
    // signed prekey: a replayed first message (as libsignal's reference
    // store does).
    async fn mark_kyber_pre_key_used(&mut self, id: KyberPreKeyId, ec_prekey_id: SignedPreKeyId, base_key: &PublicKey) -> Result<()> {
        let k = u32::from(id);
        let Some(e) = self.kyber_pre_keys.get_mut(&k) else {
            return Err(SignalProtocolError::InvalidKyberPreKeyId);
        };
        if !e.last_resort {
            self.kyber_pre_keys.remove(&k);
            return Ok(());
        }
        let seen = (u32::from(ec_prekey_id), B64.encode(base_key.serialize()));
        if e.seen.contains(&seen) {
            return Err(SignalProtocolError::InvalidMessage(CiphertextMessageType::PreKey, "reused base key".to_owned()));
        }
        e.seen.push(seen);
        Ok(())
    }
}

/// One DM device: its identity, prekeys and sessions.
#[wasm_bindgen]
pub struct Device {
    s: Snapshot,
}

fn load(identity: &[u8]) -> Res<IdentityKeyPair> {
    Ok(IdentityKeyPair::try_from(identity)?)
}

#[wasm_bindgen]
impl Device {
    /// A new device of `did`, with the account identity key pair and a
    /// registration id. Its device id comes from `putDevice` (`setDeviceId`).
    #[wasm_bindgen(constructor)]
    pub fn new(did: &str, identity: &[u8], registration_id: u32) -> Result<Device, JsError> {
        (|| -> Res<Device> {
            let pair = load(identity)?;
            Ok(Device {
                s: Snapshot {
                    version: SNAPSHOT_VERSION,
                    did: did.to_owned(),
                    device_id: None,
                    identity: Identities {
                        identity: pair.serialize().into_vec(),
                        registration_id,
                        identities: BTreeMap::new(),
                        pair: Some(pair),
                        own: sender_uuid(did),
                    },
                    sessions: Sessions::default(),
                    pre_keys: PreKeys::default(),
                    signed_pre_keys: SignedPreKeys::default(),
                    kyber_pre_keys: KyberPreKeys::default(),
                },
            })
        })()
        .map_err(js)
    }

    /// A device from its snapshot.
    pub fn restore(snapshot: &str) -> Result<Device, JsError> {
        (|| -> Res<Device> {
            let mut s: Snapshot = serde_json::from_str(snapshot)?;
            if s.version != SNAPSHOT_VERSION {
                return Err(format!("snapshot version {} isn't {SNAPSHOT_VERSION}", s.version).into());
            }
            s.identity.pair = Some(load(&s.identity.identity)?);
            s.identity.own = sender_uuid(&s.did);
            // A snapshot never trusts a key for the own account (S1).
            s.identity.identities.remove(&s.identity.own);
            if let Some(id) = s.device_id {
                device(id)?;
            }
            Ok(Device { s })
        })()
        .map_err(js)
    }

    /// The device's whole state, as JSON. It holds private keys: the webui
    /// keeps it on this device only.
    pub fn snapshot(&self) -> Result<String, JsError> {
        serde_json::to_string(&self.s).map_err(|e| js(e.into()))
    }

    #[wasm_bindgen(js_name = setDeviceId)]
    pub fn set_device_id(&mut self, device_id: u32) -> Result<(), JsError> {
        device(device_id).map_err(js)?;
        self.s.device_id = Some(device_id);
        Ok(())
    }

    #[wasm_bindgen(getter, js_name = deviceId)]
    pub fn device_id(&self) -> Option<u32> {
        self.s.device_id
    }

    #[wasm_bindgen(getter, js_name = registrationId)]
    pub fn registration_id(&self) -> u32 {
        self.s.identity.registration_id
    }

    /// The account identity public key (0x05 ‖ key).
    #[wasm_bindgen(js_name = identityKey)]
    pub fn identity_key(&self) -> Result<Vec<u8>, JsError> {
        Ok(self.pair()?.identity_key().serialize().into_vec())
    }

    /// The identity key's XEdDSA signature over `message`: `putDevice`'s
    /// `identityProof`, over `proofMessage(...)`.
    pub fn sign(&self, message: &[u8]) -> Result<Vec<u8>, JsError> {
        (|| -> Res<Vec<u8>> { Ok(self.pair_res()?.private_key().calculate_signature(message, &mut rng())?.into_vec()) })().map_err(js)
    }

    /// A new signed prekey, kept, and its public part, as `DMSignedKey` JSON.
    #[wasm_bindgen(js_name = newSignedPreKey)]
    pub fn new_signed_pre_key(&mut self, key_id: u32, now_ms: f64) -> Result<String, JsError> {
        (|| -> Res<String> {
            let mut r = rng();
            let pair = KeyPair::generate(&mut r);
            let sig = self.pair_res()?.private_key().calculate_signature(&pair.public_key.serialize(), &mut r)?;
            let record = SignedPreKeyRecord::new(key_id.into(), ts(now_ms), &pair, &sig);
            block_on(self.s.signed_pre_keys.save_signed_pre_key(key_id.into(), &record))?;
            Ok(serde_json::to_string(&SignedKey { key_id, public_key: pair.public_key.serialize().into_vec(), signature: sig.into_vec() })?)
        })()
        .map_err(js)
    }

    /// A new Kyber (ML-KEM-1024) prekey, kept, and its public part, as
    /// `DMSignedKey` JSON. `last_resort` marks the key `putDevice` carries,
    /// which is reused until it's replaced; the others are one-time keys.
    #[wasm_bindgen(js_name = newKyberPreKey)]
    pub fn new_kyber_pre_key(&mut self, key_id: u32, last_resort: bool, now_ms: f64) -> Result<String, JsError> {
        (|| -> Res<String> {
            let mut r = rng();
            let pair = kem::KeyPair::generate(kem::KeyType::Kyber1024, &mut r);
            let public = pair.public_key.serialize();
            let sig = self.pair_res()?.private_key().calculate_signature(&public, &mut r)?;
            // Not KyberPreKeyRecord::generate, which reads the system clock.
            let record = KyberPreKeyRecord::new(key_id.into(), ts(now_ms), &pair, &sig);
            self.s.kyber_pre_keys.kyber_pre_keys.insert(key_id, KyberEntry { record: record.serialize()?, last_resort, seen: vec![] });
            Ok(serde_json::to_string(&SignedKey { key_id, public_key: public.into_vec(), signature: sig.into_vec() })?)
        })()
        .map_err(js)
    }

    /// `count` new one-time EC prekeys from `first_id`, kept, and their
    /// public parts, as a JSON list of `DMPreKey`.
    #[wasm_bindgen(js_name = newPreKeys)]
    pub fn new_pre_keys(&mut self, first_id: u32, count: u32) -> Result<String, JsError> {
        (|| -> Res<String> {
            let mut r = rng();
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..count {
                let id = first_id.checked_add(i).ok_or("prekey id overflows")?;
                let pair = KeyPair::generate(&mut r);
                block_on(self.s.pre_keys.save_pre_key(id.into(), &PreKeyRecord::new(id.into(), &pair)))?;
                out.push(PreKey { key_id: id, public_key: pair.public_key.serialize().into_vec() });
            }
            Ok(serde_json::to_string(&out)?)
        })()
        .map_err(js)
    }

    /// Removes a signed prekey, once a newer one has been registered and
    /// the old one's grace period is over (rotation).
    #[wasm_bindgen(js_name = removeSignedPreKey)]
    pub fn remove_signed_pre_key(&mut self, key_id: u32) -> bool {
        self.s.signed_pre_keys.signed_pre_keys.remove(&key_id).is_some()
    }

    /// Removes a Kyber prekey: a replaced last-resort key (with the base
    /// keys it has seen), or a one-time key the PDS no longer offers.
    #[wasm_bindgen(js_name = removeKyberPreKey)]
    pub fn remove_kyber_pre_key(&mut self, key_id: u32) -> bool {
        self.s.kyber_pre_keys.kyber_pre_keys.remove(&key_id).is_some()
    }

    /// Starts a session with one device of `did` from its bundle (JSON, a
    /// `DMBundle`) and the account identity key `getBundles` returned.
    /// libsignal checks the bundle's signatures against that key, and
    /// refuses a key other than the one already trusted for `did`.
    #[wasm_bindgen(js_name = processBundle)]
    pub fn process_bundle(&mut self, did: &str, identity_key: &[u8], bundle: &str, now_ms: f64) -> Result<(), JsError> {
        (|| -> Res<()> {
            let b: Bundle = serde_json::from_str(bundle)?;
            let pre_key = match &b.pre_key {
                Some(p) => Some((p.key_id.into(), PublicKey::deserialize(&p.public_key)?)),
                None => None,
            };
            let bundle = PreKeyBundle::new(
                b.registration_id,
                device(b.device_id)?,
                pre_key,
                b.signed_pre_key.key_id.into(),
                PublicKey::deserialize(&b.signed_pre_key.public_key)?,
                b.signed_pre_key.signature.clone(),
                b.kyber_pre_key.key_id.into(),
                kem::PublicKey::deserialize(&b.kyber_pre_key.public_key)?,
                b.kyber_pre_key.signature.clone(),
                IdentityKey::decode(identity_key)?,
            )?;
            let remote = address(did, b.device_id)?;
            let local = self.local_address()?;
            let s = &mut self.s;
            block_on(process_prekey_bundle(&remote, &local, &mut s.sessions, &mut s.identity, &bundle, at(now_ms), &mut rng()))?;
            Ok(())
        })()
        .map_err(js)
    }

    /// Whether there's a session with that device of `did`.
    #[wasm_bindgen(js_name = hasSession)]
    pub fn has_session(&self, did: &str, device_id: u32) -> Result<bool, JsError> {
        let a = address(did, device_id).map_err(js)?;
        Ok(self.s.sessions.sessions.contains_key(&addr_key(&a)))
    }

    /// Forgets the session with a device (removed, or to start over).
    #[wasm_bindgen(js_name = deleteSession)]
    pub fn delete_session(&mut self, did: &str, device_id: u32) -> Result<(), JsError> {
        let a = address(did, device_id).map_err(js)?;
        self.s.sessions.sessions.remove(&addr_key(&a));
        Ok(())
    }

    /// The identity key trusted for `did`, if any. For the own DID, the
    /// account's own key.
    #[wasm_bindgen(js_name = trustedIdentity)]
    pub fn trusted_identity(&self, did: &str) -> Option<Vec<u8>> {
        if did == self.s.did {
            return self.s.identity.pair.map(|p| p.identity_key().serialize().into_vec());
        }
        self.s.identity.identities.get(&sender_uuid(did)).and_then(|k| B64.decode(k).ok())
    }

    /// Trusts a new identity key for `did`: the user accepted the changed
    /// safety number (design §6). Sending to `did` is refused until then.
    #[wasm_bindgen(js_name = acceptIdentity)]
    pub fn accept_identity(&mut self, did: &str, identity_key: &[u8]) -> Result<(), JsError> {
        (|| -> Res<()> {
            // The own account's key is this device's own: a different one
            // means this device was reset away, never something to accept.
            if did == self.s.did {
                return Err("the own account's identity can't be accepted: it's this device's key".into());
            }
            let key = IdentityKey::decode(identity_key)?;
            self.s.identity.identities.insert(sender_uuid(did), B64.encode(key.serialize()));
            Ok(())
        })()
        .map_err(js)
    }

    /// Encrypts `plaintext` for one device of `did` as a sealed-sender
    /// envelope, padded first. `sender_cert` is this device's certificate
    /// from `getSenderCertificate`.
    pub fn encrypt(&mut self, did: &str, device_id: u32, sender_cert: &[u8], plaintext: &[u8], now_ms: f64) -> Result<Vec<u8>, JsError> {
        (|| -> Res<Vec<u8>> {
            let padded = pad(plaintext)?;
            let cert = SenderCertificate::deserialize(sender_cert)?;
            let remote = address(did, device_id)?;
            let s = &mut self.s;
            Ok(block_on(sealed_sender_encrypt(&remote, &cert, &padded, &mut s.sessions, &mut s.identity, at(now_ms), &mut rng()))?)
        })()
        .map_err(js)
    }

    /// Decrypts a sealed-sender envelope for this device, checking the
    /// sender certificate against `trust_root` at `now_ms`, and returns a
    /// `Received` as JSON.
    pub fn decrypt(&mut self, envelope: &[u8], trust_root: &[u8], now_ms: f64) -> Result<String, JsError> {
        (|| -> Res<String> {
            let root = PublicKey::deserialize(trust_root)?;
            let local = self.local_address()?;
            let s = &mut self.s;
            // The outer layer first, for the certificate's server key id
            // (the client's key-id floor, #69 R1 K1). It needs only the
            // identity key.
            let usmc = block_on(sealed_sender_decrypt_to_usmc(envelope, &s.identity))?;
            let server_key_id = usmc.sender()?.signer()?.key_id()?;
            let got = block_on(sealed_sender_decrypt(
                envelope,
                &root,
                ts(now_ms),
                None,
                local.name().to_owned(),
                local.device_id(),
                &mut s.identity,
                &mut s.sessions,
                &mut s.pre_keys,
                &s.signed_pre_keys,
                &mut s.kyber_pre_keys,
            ))?;
            Ok(serde_json::to_string(&Received {
                sender_uuid: got.sender_uuid,
                device_id: u32::from(got.device_id),
                server_key_id,
                plaintext: unpad(&got.message)?,
            })?)
        })()
        .map_err(js)
    }
}

impl Device {
    fn pair_res(&self) -> Res<IdentityKeyPair> {
        Ok(self.s.identity.pair()?)
    }

    fn pair(&self) -> Result<IdentityKeyPair, JsError> {
        self.pair_res().map_err(js)
    }

    fn local_address(&self) -> Res<ProtocolAddress> {
        let id = self.s.device_id.ok_or("the device has no device id yet (setDeviceId)")?;
        address(&self.s.did, id)
    }
}

#[cfg(test)]
mod tests;
