use loupist_knowledge::Failure;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Formats {
    generation: u64,
    protocol: u64,
    min_app_version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    #[serde(flatten)]
    formats: Formats,
    session: String,
    plan_digest: String,
}

fn version(text: &str) -> Result<[u64; 3], Failure> {
    text.split('.')
        .map(str::parse)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| Failure::RecoveryRequired)?
        .try_into()
        .map_err(|_| Failure::RecoveryRequired)
}

fn regular(path: &Path) -> Result<bool, Failure> {
    match std::fs::symlink_metadata(path) {
        Ok(file) if file.is_file() && file.len() <= 65536 => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ => Err(Failure::RecoveryRequired),
    }
}

fn ledger(path: &Path) -> Option<PathBuf> {
    let profiles = path.ancestors().nth(3)?;
    if profiles.file_name()? != "profiles" {
        return None;
    }
    Some(profiles.parent()?.join(".loupist-upgrades"))
}

pub(super) struct Guard {
    root: Option<PathBuf>,
    verified: Option<Vec<u8>>,
}

impl Guard {
    pub(super) fn open(path: &Path) -> Result<Self, Failure> {
        let mut guard = Self {
            root: ledger(path),
            verified: None,
        };
        guard.check()?;
        Ok(guard)
    }

    pub(super) fn check(&mut self) -> Result<(), Failure> {
        let Some(root) = &self.root else {
            return Ok(());
        };
        match std::fs::symlink_metadata(root) {
            Ok(info) if info.is_dir() => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            _ => return Err(Failure::RecoveryRequired),
        }
        if regular(&root.join("active.json"))? {
            return Err(Failure::UpgradeInProgress);
        }
        let current = root.join("current.json");
        if !regular(&current)? {
            return Ok(());
        }
        // Another process can start an upgrade or replace the ledger with one of the same size.
        let bytes = std::fs::read(current).map_err(|_| Failure::RecoveryRequired)?;
        if self.verified.as_ref() != Some(&bytes) {
            verify(&bytes)?;
            self.verified = Some(bytes);
        }
        Ok(())
    }
}

fn verify(bytes: &[u8]) -> Result<(), Failure> {
    static FORMATS: OnceLock<serde_json::Result<Formats>> = OnceLock::new();
    let expected = FORMATS
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../../src/shared/loupist/upgrade/formats.json"
            ))
        })
        .as_ref()
        .map_err(|_| Failure::Unavailable)?;
    let ledger: Ledger = serde_json::from_slice(bytes).map_err(|_| Failure::RecoveryRequired)?;
    let actual = ledger.formats;
    if actual.generation > expected.generation
        || actual.protocol > expected.protocol
        || version(&actual.min_app_version)? > version(&expected.min_app_version)?
    {
        return Err(Failure::NewerData);
    }
    if actual.generation < expected.generation || actual.protocol < expected.protocol {
        return Err(Failure::UpgradeRequired);
    }
    if !session_id(&ledger.session)
        || ledger.plan_digest.len() != 64
        || !ledger.plan_digest.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(Failure::RecoveryRequired);
    }
    Ok(())
}

pub(super) fn session_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, c)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}
