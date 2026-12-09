use super::*;
use std::io::Cursor;

fn pe(machine: u16) -> Vec<u8> {
    let mut bytes = vec![0; 528];
    bytes[..2].copy_from_slice(b"MZ");
    bytes[60..64].copy_from_slice(&64u32.to_le_bytes());
    bytes[64..68].copy_from_slice(b"PE\0\0");
    bytes[68..70].copy_from_slice(&machine.to_le_bytes());
    bytes[84..86].copy_from_slice(&240u16.to_le_bytes());
    bytes[86..88].copy_from_slice(&0x22u16.to_le_bytes());
    bytes[88..90].copy_from_slice(&0x020bu16.to_le_bytes());
    bytes[196..200].copy_from_slice(&16u32.to_le_bytes());
    bytes[232..236].copy_from_slice(&512u32.to_le_bytes());
    bytes[236..240].copy_from_slice(&16u32.to_le_bytes());
    bytes[512..516].copy_from_slice(&16u32.to_le_bytes());
    bytes[516..518].copy_from_slice(&0x0200u16.to_le_bytes());
    bytes[518..520].copy_from_slice(&2u16.to_le_bytes());
    bytes
}

#[test]
fn checks_native_pe64_executable_and_embedded_certificate_bounds() {
    for (arch, machine) in [("x86_64", AMD64), ("aarch64", ARM64)] {
        verify_pe(&mut Cursor::new(pe(machine)), arch).unwrap();
    }
    for (offset, value) in [
        (0, 0),
        (60, 0),
        (63, 255),
        (64, 0),
        (68, 0x4c),
        (69, 0x01),
        (84, 10),
        (86, 0),
        (87, 0x20),
        (89, 1),
        (196, 4),
        (233, 0),
        (233, 3),
        (236, 0),
        (236, 17),
        (512, 32),
        (517, 1),
        (518, 1),
    ] {
        let mut bytes = pe(AMD64);
        bytes[offset] = value;
        assert_eq!(
            verify_pe(&mut Cursor::new(bytes), "x86_64")
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData,
            "offset {offset}"
        );
    }
    for n in [0, 63, 87, 239, 519, 527] {
        assert!(verify_pe(&mut Cursor::new(&pe(AMD64)[..n]), "x86_64").is_err());
    }
    for machine in [0x14c, 0x1c4, ARM64] {
        assert!(verify_pe(&mut Cursor::new(pe(machine)), "x86_64").is_err());
    }
}

#[test]
fn requires_unambiguous_google_publisher_and_explicit_code_signing_usage() {
    let subject: Vec<_> = PUBLISHER
        .iter()
        .map(|&(oid, value)| vec![(oid.to_owned(), value.to_owned())])
        .collect();
    let signing = [CODE_SIGNING.to_owned()];
    assert!(matches_google_signer(&subject, &signing));
    let mut ev_subject = subject.clone();
    ev_subject.reverse();
    ev_subject.push(vec![("2.5.4.15".into(), "Private Organization".into())]);
    assert!(matches_google_signer(&ev_subject, &signing));
    for index in 0..subject.len() {
        let mut wrong = subject.clone();
        wrong[index][0].1.push(' ');
        assert!(!matches_google_signer(&wrong, &signing));
        wrong.remove(index);
        assert!(!matches_google_signer(&wrong, &signing));
        let mut duplicate = subject.clone();
        duplicate.push(subject[index].clone());
        assert!(!matches_google_signer(&duplicate, &signing));
        let mut ambiguous = subject.clone();
        ambiguous[index].push(subject[index][0].clone());
        assert!(!matches_google_signer(&ambiguous, &signing));
    }
    assert!(!matches_google_signer(&subject, &[]));
    assert!(!matches_google_signer(
        &subject,
        &["2.5.29.37.0".to_owned()]
    ));
    assert!(!matches_google_signer(
        &subject,
        &["1.3.6.1.5.5.7.3.8".to_owned()]
    ));
}

#[cfg(windows)]
#[test]
fn rejects_invalid_files_and_other_publishers_without_copying_to_the_caller() {
    use super::super::{control, OfficialClient};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agy.exe");
    let reject = |bytes: &[u8]| {
        std::fs::write(&path, bytes).unwrap();
        let mut target = Vec::new();
        let error = control::copy_verified(OfficialClient::Agy, &path, &mut target).unwrap_err();
        assert!(control::is_unsupported_client_error(&error), "{error}");
        assert!(target.is_empty());
    };
    reject(b"not an executable");
    let machine = if cfg!(target_arch = "aarch64") {
        ARM64
    } else {
        AMD64
    };
    let mut unsigned = pe(machine);
    unsigned[232..240].fill(0);
    reject(&unsigned);
    // Structurally acceptable WIN_CERTIFICATE with no authentic PKCS#7 signature.
    reject(&pe(machine));
    let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    let mut microsoft = std::fs::read(system.join("System32/cmd.exe")).unwrap();
    reject(&microsoft);
    // The DOS stub is covered by Authenticode. Preserve the PE header and its offsets.
    microsoft[0x40] ^= 1;
    reject(&microsoft);
}
