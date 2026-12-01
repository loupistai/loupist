//! Backup pruning is restricted to images explicitly marked complete by a
//! previous successful upgrade. Files left by older builds or a torn receipt
//! are ambiguous and stay in place.

use std::collections::BTreeSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::backup_order;
use crate::fs::artifact_trust::{ensure_private_regular_file, read_private_regular_file_bounded};

const MAX_RECEIPT_BYTES: u64 = 256 * 1024;
const RECEIPT_VERSION: u32 = 1;
const OLDER_BACKUPS_TO_KEEP: usize = 1;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    version: u32,
    completed: BTreeSet<String>,
    pending: BTreeSet<String>,
}

impl Default for Receipt {
    fn default() -> Self {
        Self {
            version: RECEIPT_VERSION,
            completed: BTreeSet::new(),
            pending: BTreeSet::new(),
        }
    }
}

pub(super) struct Cohort {
    receipt: Receipt,
    path: PathBuf,
    file_name: String,
}

impl Cohort {
    pub(super) fn begin(database: &Path, backup: &Path) -> Option<Self> {
        let file_name = database.file_name()?.to_str()?.to_owned();
        let name = backup.file_name()?.to_str()?;
        let path = database.with_file_name(format!("{file_name}.upgrade-cohort.json"));
        let mut receipt = read_private_regular_file_bounded(&path, MAX_RECEIPT_BYTES)
            .ok()
            .and_then(|data| serde_json::from_slice::<Receipt>(&data).ok())
            .filter(|receipt| {
                receipt.version == RECEIPT_VERSION
                    && receipt.pending.is_disjoint(&receipt.completed)
                    && receipt
                        .pending
                        .union(&receipt.completed)
                        .all(|name| backup_order(&file_name, name).is_some())
            })
            .unwrap_or_default();
        // Reuse of a missing name (same second or a copied/restored folder)
        // protects the new image even if formerly listed as an older backup.
        receipt.completed.remove(name);
        receipt.pending.insert(name.to_owned());
        if save(&path, &receipt).is_err() {
            eprintln!("Loupist kept the upgrade backups (could not record the pending cohort)");
            return None;
        }
        Some(Self {
            receipt,
            path,
            file_name,
        })
    }

    pub(super) fn complete(mut self, backup: &Path) {
        if self.prune(backup).is_err() {
            eprintln!("Loupist left the backup cohort pending (cleanup was interrupted)");
            return;
        }
        self.receipt.completed.append(&mut self.receipt.pending);
        if save(&self.path, &self.receipt).is_err() {
            eprintln!("Loupist could not record the completed backup cohort");
        }
    }

    fn prune(&mut self, backup: &Path) -> io::Result<()> {
        let parent = backup.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let current = backup
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| backup_order(&self.file_name, name))
            .ok_or(io::ErrorKind::InvalidInput)?;
        let mut eligible = Vec::new();
        for entry in std::fs::read_dir(parent)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some((name, order)) = name
                .to_str()
                .and_then(|name| backup_order(&self.file_name, name).map(|order| (name, order)))
            else {
                continue;
            };
            if !entry.file_type()?.is_file() {
                continue;
            }
            // On clock reversal leave the whole cohort pending. This includes
            // a timestamp we cannot confidently place from a legacy writer.
            if order > current {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if self.receipt.completed.contains(name) {
                eligible.push((order, name.to_owned(), entry.path()));
            }
        }
        // Keep the current cohort in full and at least one older restore point.
        eligible.sort_unstable_by(|left, right| right.0.cmp(&left.0));
        for (_, name, path) in eligible.into_iter().skip(OLDER_BACKUPS_TO_KEEP) {
            // Removing the entry cannot follow a link substituted by a rename.
            std::fs::remove_file(path)?;
            self.receipt.completed.remove(&name);
        }
        // Forget entries for images removed outside Loupist.
        self.receipt.completed.retain(|name| {
            parent
                .join(name)
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.is_file())
        });
        Ok(())
    }
}

fn save(path: &Path, receipt: &Receipt) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let bytes = serde_json::to_vec(receipt)?;
    if bytes.len() as u64 > MAX_RECEIPT_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(&bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path)?;
    ensure_private_regular_file(path).map_err(io::Error::other)?;
    #[cfg(unix)]
    std::fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
pub(in crate::store) fn record_completed_for_test(database: &Path, files: &[&Path]) {
    let name = database.file_name().unwrap().to_str().unwrap();
    let path = database.with_file_name(format!("{name}.upgrade-cohort.json"));
    save(
        &path,
        &Receipt {
            completed: files
                .iter()
                .map(|file| file.file_name().unwrap().to_str().unwrap().to_owned())
                .collect(),
            ..Receipt::default()
        },
    )
    .unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn backup(directory: &Path, stamp: &str) -> PathBuf {
        let path = directory.join(format!("catalog.sqlite3.upgrade-backup-{stamp}"));
        std::fs::write(&path, b"fixture").unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn persisted_receipt_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("catalog.sqlite3");
        let first = backup(dir.path(), "20000101T000000Z");
        let cohort = Cohort::begin(&database, &first).unwrap();
        let path = cohort.path.clone();
        let mode = || path.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(), 0o600);

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        cohort.complete(&first);
        assert_eq!(mode(), 0o600);
        let bytes = read_private_regular_file_bounded(&path, MAX_RECEIPT_BYTES).unwrap();
        let receipt: Receipt = serde_json::from_slice(&bytes).unwrap();
        assert!(receipt
            .completed
            .contains(first.file_name().unwrap().to_str().unwrap()));
        assert!(receipt.pending.is_empty());
    }

    #[test]
    fn interrupted_cleanup_keeps_same_second_backups_until_a_later_completed_cycle() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let database = dir.join("catalog.sqlite3");
        let first = backup(dir, "20000101T000000Z");
        let second = backup(dir, "20000101T000000Z-1");
        Cohort::begin(&database, &first).unwrap();

        let third = backup(dir, "20000101T000000Z-2");
        Cohort::begin(&database, &second).unwrap();
        // An ambiguous later timestamp prevents completion of the receipt.
        Cohort::begin(&database, &second).unwrap().complete(&second);
        let pending = Cohort::begin(&database, &third).unwrap();
        assert_eq!(pending.receipt.pending.len(), 3);
        assert!(pending.receipt.completed.is_empty());
        pending.complete(&third);
        assert!([&first, &second, &third].iter().all(|path| path.is_file()));

        let later = backup(dir, "20010101T000000Z");
        Cohort::begin(&database, &later).unwrap().complete(&later);
        assert!(!first.exists());
        assert!(!second.exists());
        assert!(third.is_file());
        assert!(later.is_file());
    }
}
