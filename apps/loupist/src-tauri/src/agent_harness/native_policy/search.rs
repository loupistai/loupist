//! Search only a bounded list of individually admitted entries. Search engines
//! never walk the host tree themselves or read ambient git configuration.

use std::{
    fs, io,
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde_json::{json, Value};

use super::{
    decide, probe_target, Exposure, NativeDecision, NativeRequest, NativeRoots, NativeTool,
    TargetProbe,
};

const MAX_ENTRIES: usize = 10_000;
const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_IGNORE_BYTES: u64 = 64 * 1024;
const MAX_DEPTH: usize = 64;

fn identity_json(dev: u64, ino: u64) -> Value {
    json!({"dev": dev.to_string(), "ino": ino.to_string()})
}

fn open_verified_ignore_file(
    path: &Path,
    expected_dev: u64,
    expected_ino: u64,
) -> Option<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let file = options.open(path).ok()?;
        let after = file.metadata().ok()?;
        if !after.is_file()
            || after.nlink() != 1
            || after.len() > MAX_IGNORE_BYTES
            || after.dev() != expected_dev
            || after.ino() != expected_ino
        {
            return None;
        }
        Some(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        let file = options.open(path).ok()?;
        if !crate::fs::windows::handle_is_allowed(
            &file,
            crate::fs::WindowsEntryPolicy::WorkspaceLocalAccess,
        )
        .ok()?
            || !crate::fs::windows::file_is_regular_disk(&file)
        {
            return None;
        }
        let (after_id, links, attrs) = crate::fs::windows::file_information(&file).ok()?;
        let len = file.metadata().ok()?.len();
        if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0
            || links != 1
            || len > MAX_IGNORE_BYTES
            || after_id.device != expected_dev
            || after_id.inode != expected_ino
        {
            return None;
        }
        Some(file)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (path, expected_dev, expected_ino);
        None
    }
}

fn allowed(path: &Path, roots: &NativeRoots, exposure: Exposure) -> bool {
    matches!(
        decide(
            &NativeRequest {
                tool: NativeTool::Read,
                target: Some(path.to_path_buf()),
            },
            roots,
            exposure
        ),
        NativeDecision::AllowFile { .. }
    )
}

fn ignore_rules(directory: &Path, roots: &NativeRoots, exposure: Exposure) -> Gitignore {
    let mut builder = GitignoreBuilder::new(directory);
    // No global config, parent directories, .git/info/exclude, or symlinked
    // ignore files: those could otherwise read a protected path during a search.
    for name in [".gitignore", ".ignore"] {
        let path = directory.join(name);
        if !allowed(&path, roots, exposure) {
            continue;
        }
        let TargetProbe::RegularFile { dev, ino, nlink: 1 } = probe_target(&path) else {
            continue;
        };
        let Some(file) = open_verified_ignore_file(&path, dev, ino) else {
            continue;
        };
        let mut text = String::new();
        if file
            .take(MAX_IGNORE_BYTES + 1)
            .read_to_string(&mut text)
            .is_err()
            || text.len() > MAX_IGNORE_BYTES as usize
        {
            continue;
        }
        for line in text.lines() {
            let _ = builder.add_line(Some(path.clone()), line);
        }
    }
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

struct Scan<'a> {
    roots: &'a NativeRoots,
    exposure: Exposure,
    entries: Vec<Value>,
    scanned: usize,
    bytes: usize,
    started: Instant,
    truncated: bool,
}

impl Scan<'_> {
    fn budget(&mut self, depth: usize) -> bool {
        if self.scanned >= MAX_ENTRIES
            || self.bytes >= MAX_MANIFEST_BYTES
            || depth > MAX_DEPTH
            || self.started.elapsed() > Duration::from_secs(5)
        {
            self.truncated = true;
            return false;
        }
        true
    }

    fn add(&mut self, path: &Path, is_dir: bool, identity: Value) {
        let entry = json!({"path": path, "directory": is_dir, "identity": identity});
        self.bytes += entry.to_string().len();
        self.entries.push(entry);
    }

    fn walk(
        &mut self,
        directory: &Path,
        recursive: bool,
        parents: &[Gitignore],
        depth: usize,
    ) -> io::Result<()> {
        if !self.budget(depth) || !allowed(directory, self.roots, self.exposure) {
            return Ok(());
        }
        let mut rules = parents.to_vec();
        if recursive {
            rules.push(ignore_rules(directory, self.roots, self.exposure));
        }
        // One unreadable or vanished entry below the search root must not fail
        // the whole search: leave it out and report the listing as partial.
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if depth == 0 => return Err(error),
            Err(_) => {
                self.truncated = true;
                return Ok(());
            }
        };
        // Stream entries instead of collecting an unbounded directory first.
        for entry in entries {
            if !self.budget(depth) {
                break;
            }
            self.scanned += 1;
            let Ok(entry) = entry else {
                self.truncated = true;
                continue;
            };
            let path = entry.path();
            if !allowed(&path, self.roots, self.exposure) {
                continue;
            }
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                self.truncated = true;
                continue;
            };
            // Do not traverse links or expose devices, FIFOs or sockets. Direct
            // file reads can resolve an admitted link through the normal gate.
            if !(metadata.is_file() || metadata.is_dir()) {
                continue;
            }
            let entry_identity = match probe_target(&path) {
                TargetProbe::Directory { dev, ino } if metadata.is_dir() => identity_json(dev, ino),
                TargetProbe::RegularFile { dev, ino, nlink: 1 } if metadata.is_file() => {
                    identity_json(dev, ino)
                }
                TargetProbe::Directory { .. }
                | TargetProbe::RegularFile { .. }
                | TargetProbe::Other => continue,
                TargetProbe::Missing | TargetProbe::Inaccessible => {
                    self.truncated = true;
                    continue;
                }
            };
            if recursive {
                let ignored = rules
                    .iter()
                    .rev()
                    .find_map(|rule| {
                        let found = rule.matched(&path, metadata.is_dir());
                        (!found.is_none()).then(|| found.is_ignore())
                    })
                    .unwrap_or(false);
                if ignored || entry.file_name() == "node_modules" {
                    continue;
                }
            }
            self.add(&path, metadata.is_dir(), entry_identity);
            if recursive && metadata.is_dir() {
                self.walk(&path, true, &rules, depth + 1)?;
            }
        }
        Ok(())
    }
}

pub fn snapshot(
    root: &Path,
    roots: &NativeRoots,
    exposure: Exposure,
    recursive: bool,
) -> io::Result<Value> {
    let mut scan = Scan {
        roots,
        exposure,
        entries: Vec::new(),
        scanned: 0,
        bytes: 0,
        started: Instant::now(),
        truncated: false,
    };
    let directory = match probe_target(root) {
        TargetProbe::Directory { .. } => {
            scan.walk(root, recursive, &[], 0)?;
            true
        }
        TargetProbe::RegularFile { dev, ino, nlink: 1 } if allowed(root, roots, exposure) => {
            scan.add(root, false, identity_json(dev, ino));
            false
        }
        TargetProbe::Missing => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Workspace file or directory not found",
            ));
        }
        TargetProbe::RegularFile { .. } | TargetProbe::Inaccessible | TargetProbe::Other => {
            return Err(io::Error::other(
                "Search target is not a regular file or directory",
            ));
        }
    };
    scan.entries
        .sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(json!({
        "directory": directory,
        "entries": scan.entries,
        "truncated": scan.truncated,
        "require_identity": true,
    }))
}
