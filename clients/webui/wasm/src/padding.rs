//! Padding before encryption (design §5, R1 M2). A stored envelope's length
//! then says only which bucket its message is in.
//!
//! The plaintext gets a `0x80` end marker, then zeros up to
//! `padded_len(len + 1)`: topics-api's `DMPaddedLen` (a multiple of 256
//! bytes up to 4 KiB, then the next power of two). The marker counts, so
//! the longest plaintext is `DMMaxPlaintextBytes - 1` bytes and pads to
//! exactly `DMMaxPlaintextBytes`.

use wasm_bindgen::prelude::*;

/// topics-api `DMMaxPlaintextBytes`: the largest padded plaintext.
pub const MAX_PADDED: usize = 64 << 10;

/// topics-api `DMPaddedLen`, the same function (its test table is pinned in
/// tests.rs).
#[wasm_bindgen(js_name = paddedLen)]
pub fn padded_len(n: usize) -> usize {
    const STEP: usize = 256;
    const LINEAR_MAX: usize = 4 << 10;
    if n == 0 {
        return STEP;
    }
    if n <= LINEAR_MAX {
        return n.div_ceil(STEP) * STEP;
    }
    if n > MAX_PADDED {
        return n;
    }
    let mut p = LINEAR_MAX;
    while p < n {
        p <<= 1;
    }
    p
}

/// The longest plaintext a message can carry.
#[wasm_bindgen(js_name = maxPlaintextBytes)]
pub fn max_plaintext_bytes() -> usize {
    MAX_PADDED - 1
}

/// Pads `plaintext` with the end marker and zeros to its bucket.
pub fn pad(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    if plaintext.len() > max_plaintext_bytes() {
        return Err(format!("a message is at most {} bytes", max_plaintext_bytes()));
    }
    let mut out = Vec::with_capacity(padded_len(plaintext.len() + 1));
    out.extend_from_slice(plaintext);
    out.push(0x80);
    out.resize(padded_len(plaintext.len() + 1), 0);
    Ok(out)
}

/// Removes the padding: everything from the last `0x80` on, which must be
/// followed only by zeros, with the whole exactly its bucket's length.
pub fn unpad(padded: &[u8]) -> Result<Vec<u8>, String> {
    let marker = padded.iter().rposition(|&b| b != 0).ok_or("padding without an end marker")?;
    if padded[marker] != 0x80 {
        return Err("padding without an end marker".into());
    }
    if padded.len() != padded_len(marker + 1) {
        return Err(format!("a {}-byte message isn't padded to its bucket", padded.len()));
    }
    Ok(padded[..marker].to_vec())
}
