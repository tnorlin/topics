//! Native tests of the bridge's own wire formats, against topics-api's and
//! topics-pds's vectors. The libsignal flows are tested from JavaScript,
//! against the built module (src/dm/bridge.test.ts).

use super::*;

// topics-api TestDMDeviceProofMessageGolden: the PDS rebuilds these bytes.
#[test]
fn proof_message_is_topics_api_golden() {
    let got = proof_bytes("did:plc:a", 7, 1, &[5, 1, 2], 2, &[9], 1_700_000_000.0, false, false).unwrap();
    let want: &[u8] = b"topics-dm-device-v1\x00\x00\x09did:plc:a\x00\x00\x00\x07\x00\x00\x00\x01\x00\x03\x05\x01\x02\x00\x00\x00\x02\x00\x01\x09\x00\x00\x00\x00\x65\x53\xf1\x00\x00";
    assert_eq!(got, want);
    // The flags byte: update, reset, both.
    for (update, reset, flags) in [(true, false, 1u8), (false, true, 2), (true, true, 3)] {
        let b = proof_bytes("did:plc:a", 7, 1, &[5, 1, 2], 2, &[9], 1_700_000_000.0, update, reset).unwrap();
        assert_eq!(b[..b.len() - 1], want[..want.len() - 1]);
        assert_eq!(*b.last().unwrap(), flags);
    }
}

#[test]
fn proof_message_refuses_what_it_cant_encode() {
    assert!(proof_bytes("did:plc:a", 7, 1, &[5], 2, &[9], 1.5, false, false).is_err());
    assert!(proof_bytes("did:plc:a", 7, 1, &vec![0; 70_000], 2, &[9], 1.0, false, false).is_err());
    assert!(proof_bytes(&"x".repeat(70_000), 7, 1, &[5], 2, &[9], 1.0, false, false).is_err());
}

// topics-pds TestSenderUUID: the PDS names the sender by this UUID.
#[test]
fn sender_uuid_is_topics_pds() {
    assert_eq!(sender_uuid("did:plc:ewvi7nxzyoun6zhxrhs64oiz"), "3b5609f5-27cb-532e-8a4a-818fd0f5977e");
}

// topics-api TestDMPaddedLen's table.
#[test]
fn padded_len_is_topics_api() {
    for (n, want) in [
        (0, 256), (1, 256), (256, 256), (257, 512), (4095, 4096), (4096, 4096),
        (4097, 8192), (8192, 8192), (8193, 16384), (65535, 65536), (65536, 65536), (65537, 65537),
    ] {
        assert_eq!(padded_len(n), want, "padded_len({n})");
    }
}

#[test]
fn pad_round_trips_into_its_bucket() {
    for n in [0, 1, 254, 255, 256, 4095, 4096, 4097, 30_000, max_plaintext_bytes()] {
        let p: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
        let padded = pad(&p).unwrap();
        assert_eq!(padded.len(), padded_len(n + 1), "n={n}");
        assert_eq!(unpad(&padded).unwrap(), p, "n={n}");
    }
    // A plaintext ending in zeros or 0x80 still round-trips.
    for p in [vec![0u8; 300], vec![0x80; 300], vec![1, 0x80, 0]] {
        assert_eq!(unpad(&pad(&p).unwrap()).unwrap(), p);
    }
    assert_eq!(pad(&vec![0; max_plaintext_bytes()]).unwrap().len(), 64 << 10);
    assert!(pad(&vec![0; max_plaintext_bytes() + 1]).is_err());
}

#[test]
fn unpad_refuses_bad_padding() {
    assert!(unpad(&[0; 256]).is_err(), "no marker");
    assert!(unpad(&[]).is_err(), "empty");
    let mut wrong_marker = vec![0u8; 256];
    wrong_marker[10] = 0x81;
    assert!(unpad(&wrong_marker).is_err(), "not 0x80");
    let mut not_bucket = pad(b"hi").unwrap();
    not_bucket.push(0);
    assert!(unpad(&not_bucket).is_err(), "longer than its bucket");
    let mut short = pad(b"hi").unwrap();
    short.truncate(200);
    assert!(unpad(&short).is_err(), "shorter than its bucket");
}

/// Writes src/dm/testdata/certs.json, the sealed-sender fixtures of the
/// JavaScript tests: a throwaway trust root and server key, two accounts
/// and an impostor of the first, with sender certificates valid until 2100. Test-only keys,
/// never used anywhere else. Regenerate with
///   cargo test -- --ignored write_fixtures
#[test]
#[ignore]
fn write_fixtures() {
    use std::fmt::Write as _;
    let mut r = rng();
    let root = KeyPair::generate(&mut r);
    let server = KeyPair::generate(&mut r);
    let server_cert = ServerCertificate::new(1, server.public_key, &root.private_key, &mut r).unwrap();
    let expires = Timestamp::from_epoch_millis(4_102_444_800_000); // 2100-01-01
    let mut json = String::from("{\n");
    writeln!(json, "  \"note\": \"Test-only keys for src/dm/bridge.test.ts, from wasm/src/tests.rs write_fixtures.\",").unwrap();
    writeln!(json, "  \"trustRoot\": \"{}\",", B64.encode(root.public_key.serialize())).unwrap();
    writeln!(json, "  \"serverKeyId\": 1,").unwrap();
    writeln!(json, "  \"expiresMs\": {},", expires.epoch_millis()).unwrap();
    // The impostor's certificate names Alice's sender UUID with a key that
    // isn't Alice's: a device the server added to her account (#75 R1 S1).
    // bobReset is Bob's account under a new identity (an identity reset).
    let accounts = [
        ("alice", "did:plc:alicefixture000000000000", 1u8),
        ("bob", "did:plc:bobfixture00000000000000", 2u8),
        ("impostor", "did:plc:alicefixture000000000000", 9u8),
        ("bobReset", "did:plc:bobfixture00000000000000", 1u8),
    ];
    let mut alice = None;
    for (i, (name, did, dev)) in accounts.iter().enumerate() {
        let id = IdentityKeyPair::generate(&mut r);
        if *name == "alice" {
            alice = Some(id);
        }
        let cert = SenderCertificate::new(
            sender_uuid(did), None, *id.public_key(), DeviceId::new(*dev).unwrap(), expires, server_cert.clone(), &server.private_key, &mut r,
        )
        .unwrap();
        // A certificate for each of devices 1 to 3 too, for the multi-device
        // messaging tests (src/dm/messaging.test.ts).
        let mut more = Vec::new();
        for d in 1u8..=3 {
            let c = SenderCertificate::new(
                sender_uuid(did), None, *id.public_key(), DeviceId::new(d).unwrap(), expires, server_cert.clone(), &server.private_key, &mut r,
            )
            .unwrap();
            more.push(format!("\"{d}\": \"{}\"", B64.encode(c.serialized().unwrap())));
        }
        writeln!(
            json,
            "  \"{name}\": {{ \"did\": \"{did}\", \"deviceId\": {dev}, \"identity\": \"{}\", \"senderCertificate\": \"{}\", \"certs\": {{ {} }} }}{}",
            B64.encode(id.serialize()),
            B64.encode(cert.serialized().unwrap()),
            more.join(", "),
            if i + 1 < accounts.len() { "," } else { "" }
        )
        .unwrap();
    }
    // Alice's key and device under Bob's sender UUID: a certificate a
    // compromised PDS could issue, which the client must refuse by name.
    let misnamed = SenderCertificate::new(
        sender_uuid(accounts[1].1), None, *alice.unwrap().public_key(), DeviceId::new(1).unwrap(), expires, server_cert.clone(), &server.private_key, &mut r,
    )
    .unwrap();
    json.truncate(json.trim_end().len());
    writeln!(json, ",\n  \"misnamed\": {{ \"senderCertificate\": \"{}\" }}", B64.encode(misnamed.serialized().unwrap())).unwrap();
    json.push_str("}\n");
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/dm/testdata/certs.json");
    std::fs::create_dir_all(concat!(env!("CARGO_MANIFEST_DIR"), "/../src/dm/testdata")).unwrap();
    std::fs::write(path, json).unwrap();
}
