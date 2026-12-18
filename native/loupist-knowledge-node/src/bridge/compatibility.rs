use loupist_knowledge_boundary::Failure;
use serde::Deserialize;
use std::path::{Path, PathBuf};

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

pub(super) fn ledger(path: &Path) -> Option<PathBuf> {
    let profiles = path.ancestors().nth(3)?;
    if profiles.file_name()? != "profiles" {
        return None;
    }
    Some(profiles.parent()?.join(".loupist-upgrades"))
}

pub(super) fn verify(root: Option<&Path>) -> Result<(), Failure> {
    let Some(root) = root else { return Ok(()) };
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
    let expected: Formats = serde_json::from_str(include_str!(
        "../../../../src/shared/loupist/upgrade/formats.json"
    ))
    .expect("formats");
    let ledger: Ledger =
        serde_json::from_slice(&std::fs::read(current).map_err(|_| Failure::RecoveryRequired)?)
            .map_err(|_| Failure::RecoveryRequired)?;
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
    if ledger.session.len() != 36
        || !ledger.session.bytes().enumerate().all(|(index, c)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
        || ledger.plan_digest.len() != 64
        || !ledger.plan_digest.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(Failure::RecoveryRequired);
    }
    Ok(())
}
