//! topics-api `DMDeviceProofMessage`: the bytes `putDevice`'s
//! `identityProof` signs (R2 P2). The PDS rebuilds them and verifies the
//! signature, so they must match byte for byte; tests.rs pins topics-api's
//! golden vector.
//!
//! ```text
//! context ‖ 0x00 ‖ u16(len did) ‖ did ‖ u32(registrationId)
//! ‖ u32(signedPreKey.keyId) ‖ u16(len) ‖ signedPreKey.publicKey
//! ‖ u32(kyberLastResort.keyId) ‖ u16(len) ‖ kyberLastResort.publicKey
//! ‖ i64(proofTime, Unix seconds) ‖ u8(flags)
//! ```
//! All integers big-endian.

use wasm_bindgen::prelude::*;

/// topics-api `DMDeviceProofContext`.
pub const CONTEXT: &str = "topics-dm-device-v1";
/// topics-api `DMProofFlagUpdate`: Auth is set, an update of the calling device.
pub const FLAG_UPDATE: u8 = 1 << 0;
/// topics-api `DMProofFlagReset`: ResetIdentity is set.
pub const FLAG_RESET: u8 = 1 << 1;

fn put16(b: &mut Vec<u8>, field: &str, v: &[u8]) -> Result<(), String> {
    let n = u16::try_from(v.len()).map_err(|_| format!("{field} is too long"))?;
    b.extend_from_slice(&n.to_be_bytes());
    b.extend_from_slice(v);
    Ok(())
}

/// The proof message for a `putDevice` request. `proof_time` is in Unix
/// seconds; `update` is set when the request carries device auth, `reset`
/// when it resets the identity.
#[wasm_bindgen(js_name = proofMessage)]
#[allow(clippy::too_many_arguments)]
pub fn proof_message(
    did: &str,
    registration_id: u32,
    signed_key_id: u32,
    signed_public: &[u8],
    kyber_key_id: u32,
    kyber_public: &[u8],
    proof_time: f64,
    update: bool,
    reset: bool,
) -> Result<Vec<u8>, JsError> {
    proof_bytes(did, registration_id, signed_key_id, signed_public, kyber_key_id, kyber_public, proof_time, update, reset)
        .map_err(|e| JsError::new(&e))
}

/// `proof_message` without the JS error type, for native tests.
#[allow(clippy::too_many_arguments)]
pub fn proof_bytes(
    did: &str,
    registration_id: u32,
    signed_key_id: u32,
    signed_public: &[u8],
    kyber_key_id: u32,
    kyber_public: &[u8],
    proof_time: f64,
    update: bool,
    reset: bool,
) -> Result<Vec<u8>, String> {
    {
        if proof_time.fract() != 0.0 || !(i64::MIN as f64..=i64::MAX as f64).contains(&proof_time) {
            return Err("proofTime must be whole Unix seconds".into());
        }
        let mut b = Vec::with_capacity(CONTEXT.len() + 32 + did.len() + signed_public.len() + kyber_public.len());
        b.extend_from_slice(CONTEXT.as_bytes());
        b.push(0);
        put16(&mut b, "did", did.as_bytes())?;
        b.extend_from_slice(&registration_id.to_be_bytes());
        b.extend_from_slice(&signed_key_id.to_be_bytes());
        put16(&mut b, "the signed prekey", signed_public)?;
        b.extend_from_slice(&kyber_key_id.to_be_bytes());
        put16(&mut b, "the Kyber prekey", kyber_public)?;
        b.extend_from_slice(&(proof_time as i64).to_be_bytes());
        b.push(if update { FLAG_UPDATE } else { 0 } | if reset { FLAG_RESET } else { 0 });
        Ok(b)
    }
}
