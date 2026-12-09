//! File format and publisher requirements for the staged Windows client.
use super::control::invalid;
use std::io::{self, Read, Seek, SeekFrom};

const AMD64: u16 = 0x8664;
const ARM64: u16 = 0xaa64;
const CODE_SIGNING: &str = "1.3.6.1.5.5.7.3.3";
const PUBLISHER: [(&str, &str); 5] = [
    ("2.5.4.3", "Google LLC"),
    ("2.5.4.10", "Google LLC"),
    ("2.5.4.7", "Mountain View"),
    ("2.5.4.8", "California"),
    ("2.5.4.6", "US"),
];

/// PE32+ uses a file offset (not an RVA) for data directory 4, the certificate table.
fn verify_pe(input: &mut (impl Read + Seek), arch: &str) -> io::Result<()> {
    let machine = match arch {
        "x86_64" => AMD64,
        "aarch64" => ARM64,
        _ => return Err(invalid()),
    };
    let len = input.seek(SeekFrom::End(0))?;
    let mut read_at = |offset: u64, bytes: &mut [u8]| -> io::Result<()> {
        if offset > len || bytes.len() as u64 > len - offset {
            return Err(invalid());
        }
        input.seek(SeekFrom::Start(offset))?;
        input.read_exact(bytes)
    };
    let mut dos = [0; 64];
    read_at(0, &mut dos)?;
    let pe = u32::from_le_bytes(dos[60..64].try_into().unwrap()) as u64;
    if dos[..2] != *b"MZ" || pe < dos.len() as u64 {
        return Err(invalid());
    }
    let mut coff = [0; 24];
    read_at(pe, &mut coff)?;
    let flags = u16::from_le_bytes([coff[22], coff[23]]);
    let optional_size = u16::from_le_bytes([coff[20], coff[21]]) as u64;
    let optional_offset = pe + coff.len() as u64;
    let mut optional = [0; 152];
    if coff[..4] != *b"PE\0\0"
        || coff[4..6] != machine.to_le_bytes()
        || flags & 0x0002 == 0
        || flags & 0x2000 != 0
        || optional_size < optional.len() as u64
        || optional_offset + optional_size > len
    {
        return Err(invalid());
    }
    read_at(optional_offset, &mut optional)?;
    let directories = u32::from_le_bytes(optional[108..112].try_into().unwrap());
    let offset = u32::from_le_bytes(optional[144..148].try_into().unwrap()) as u64;
    let size = u32::from_le_bytes(optional[148..152].try_into().unwrap());
    if optional[..2] != 0x020bu16.to_le_bytes()
        || directories < 5
        || offset < optional_offset + optional_size
        || !offset.is_multiple_of(8)
        || size < 8
        || offset + size as u64 > len
    {
        return Err(invalid());
    }
    let mut certificate = [0; 8];
    read_at(offset, &mut certificate)?;
    let entry_size = u32::from_le_bytes(certificate[..4].try_into().unwrap());
    if !(9..=size).contains(&entry_size)
        || certificate[4..6] != 0x0200u16.to_le_bytes()
        || certificate[6..] != 2u16.to_le_bytes()
    {
        return Err(invalid());
    }
    Ok(())
}

type RelativeName = Vec<(String, String)>;

fn matches_google_signer(subject: &[RelativeName], usages: &[String]) -> bool {
    if !usages.iter().any(|usage| usage == CODE_SIGNING)
        || !subject.iter().all(|rdn| rdn.len() == 1)
    {
        return false;
    }
    PUBLISHER.iter().all(|&(oid, expected)| {
        subject
            .iter()
            .flatten()
            .filter(|(key, _)| key == oid)
            .map(|(_, value)| value.as_str())
            .eq([expected])
    })
}

#[cfg(windows)]
mod trust;
#[cfg(windows)]
pub(super) use trust::verify;
#[cfg(test)]
mod tests;
