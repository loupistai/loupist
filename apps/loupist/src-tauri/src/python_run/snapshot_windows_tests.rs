use super::*;
use std::{fs as disk, path::PathBuf, process::Command};

struct Fixture {
    _temp: tempfile::TempDir,
    roots: NativeRoots,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let folder = |name: &str| {
            let path = temp.path().join(name);
            disk::create_dir_all(&path).unwrap();
            path
        };
        let roots = NativeRoots::new(
            &folder("한글 research"),
            &folder("global"),
            &folder("app"),
            &folder("한글 research/.loupist"),
            &folder("scratch"),
            &folder("attachments"),
            None,
        );
        folder("한글 research/notes");
        Self { _temp: temp, roots }
    }

    fn host(&self, path: &str) -> PathBuf {
        self.roots.workspace.join(path)
    }
}

fn prepare(roots: &NativeRoots) -> Result<Prepared, PythonError> {
    prepare_snapshot(roots, RuntimeProtection::default(), Staging::new().unwrap())
}

fn guest(prepared: &Prepared, path: &str) -> PathBuf {
    prepared.snapshot_dir().join("workspace").join(path)
}

fn conflicts(report: &WriteReport) -> BTreeSet<(&str, &str)> {
    report
        .conflicts
        .iter()
        .map(|item| (item.path.as_str(), item.reason))
        .collect()
}

#[test]
fn sealed_snapshot_admits_only_scratch_and_reopens_as_a_working_directory() {
    let prepared = prepare_sealed().unwrap();
    let staging = prepared.snapshot_dir().to_path_buf();
    assert!(prepared.writable_names().is_empty());
    assert!(staging.join("scratch/matplotlib").is_dir());
    assert!(!staging.join("workspace/outputs").exists());
    let reopened = crate::fs::windows::open_directory_no_reparse(&staging).unwrap();
    drop(reopened);
    let output = Command::new("cmd.exe")
        .args(["/d", "/c", "exit 0"])
        .current_dir(&staging)
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(prepared.writeback().unwrap().changed.is_empty());
    drop(prepared);
    assert!(!staging.exists());
}

#[test]
fn copies_authorized_changes_and_retains_export_taint() {
    let fixture = Fixture::new();
    disk::create_dir(fixture.host("Outputs")).unwrap();
    disk::write(fixture.host("notes/한글.txt"), b"original").unwrap();
    disk::write(fixture.host("notes/delete.txt"), b"delete me").unwrap();
    disk::write(fixture.host("README.md"), b"read only").unwrap();
    disk::write(fixture.roots.attachments.join("clip.txt"), b"tagged").unwrap();
    disk::write(fixture.roots.scratch.join("pad.txt"), b"temporary").unwrap();
    export_trust::record_digest(&fixture.roots.app_data, &hex::encode(hash(b"tagged"))).unwrap();
    let prepared = prepare(&fixture.roots).unwrap();
    assert_eq!(prepared.writable_names(), ["notes", "outputs"]);
    assert!(prepared.untrusted_inputs);
    assert_eq!(
        disk::read(guest(&prepared, "README.md")).unwrap(),
        b"read only"
    );
    assert_eq!(
        disk::read(prepared.snapshot_dir().join("attachments/clip.txt")).unwrap(),
        b"tagged"
    );
    assert_eq!(
        disk::read(prepared.snapshot_dir().join("scratch/pad.txt")).unwrap(),
        b"temporary"
    );
    disk::write(guest(&prepared, "notes/한글.txt"), b"changed").unwrap();
    disk::remove_file(guest(&prepared, "notes/delete.txt")).unwrap();
    disk::create_dir(guest(&prepared, "notes/nested")).unwrap();
    disk::write(guest(&prepared, "notes/nested/result.csv"), b"1,2").unwrap();
    disk::write(guest(&prepared, "outputs/chart.png"), b"chart").unwrap();
    disk::write(guest(&prepared, "README.md"), b"ignored").unwrap();
    let report = prepared.writeback().unwrap();
    assert!(conflicts(&report).is_empty(), "{:?}", conflicts(&report));
    assert!(!report.truncated);
    assert_eq!(
        report.changed,
        [
            "notes/nested/result.csv",
            "notes/한글.txt",
            "notes/delete.txt",
            "outputs/chart.png"
        ]
    );
    assert_eq!(
        disk::read(fixture.host("notes/한글.txt")).unwrap(),
        b"changed"
    );
    assert!(!fixture.host("notes/delete.txt").exists());
    assert_eq!(
        disk::read(fixture.host("notes/nested/result.csv")).unwrap(),
        b"1,2"
    );
    assert_eq!(
        disk::read(fixture.host("Outputs/chart.png")).unwrap(),
        b"chart"
    );
    assert_eq!(disk::read(fixture.host("README.md")).unwrap(), b"read only");
    assert!(
        export_trust::contains_at(&fixture.roots.app_data, &hex::encode(hash(b"chart"))).unwrap()
    );
}

#[test]
fn declines_host_replacements_hard_links_junctions_and_protected_paths() {
    let fixture = Fixture::new();
    for name in ["changed", "replaced", "locked", "duplicate", "stamped"] {
        disk::write(fixture.host(&format!("notes/{name}.txt")), b"old").unwrap();
    }
    for dir in ["notes/nested", "notes/protected.git/hooks", ".hidden"] {
        disk::create_dir_all(fixture.host(dir)).unwrap();
    }
    disk::write(
        fixture.host("notes/protected.git/hooks/private"),
        b"protected",
    )
    .unwrap();
    disk::write(fixture.host("AGENTS.md"), b"protected").unwrap();
    disk::write(fixture.host(".hidden/private"), b"protected").unwrap();
    disk::hard_link(
        fixture.host("notes/duplicate.txt"),
        fixture.roots.app_data.join("other"),
    )
    .unwrap();
    junction(&fixture.host("prelink"), &fixture.roots.app_data);
    let prepared = prepare(&fixture.roots).unwrap();
    assert!(!guest(&prepared, "notes/duplicate.txt").exists());
    assert!(!guest(&prepared, "notes/protected.git/hooks").exists());
    assert!(!guest(&prepared, "prelink").exists());
    assert!(!guest(&prepared, "AGENTS.md").exists());
    assert!(!guest(&prepared, ".hidden").exists());

    disk::write(fixture.host("notes/changed.txt"), b"concurrent").unwrap();
    disk::rename(
        fixture.host("notes/replaced.txt"),
        fixture.host("notes/moved.txt"),
    )
    .unwrap();
    disk::write(fixture.host("notes/replaced.txt"), b"old").unwrap();
    disk::remove_dir(fixture.host("notes/nested")).unwrap();
    junction(&fixture.host("notes/nested"), &fixture.roots.app_data);
    disk::hard_link(
        fixture.host("notes/stamped.txt"),
        fixture.roots.app_data.join("stamped"),
    )
    .unwrap();
    let locked = disk::OpenOptions::new()
        .write(true)
        .open(fixture.host("notes/locked.txt"))
        .unwrap();
    for name in ["changed", "replaced", "locked", "stamped"] {
        disk::write(guest(&prepared, &format!("notes/{name}.txt")), b"attempt").unwrap();
    }
    disk::write(guest(&prepared, "notes/nested/escape.txt"), b"escape").unwrap();
    disk::create_dir_all(guest(&prepared, "notes/protected.git/hooks")).unwrap();
    disk::write(guest(&prepared, "notes/protected.git/hooks/new"), b"escape").unwrap();
    let report = prepared.writeback().unwrap();
    assert!(report.changed.is_empty());
    assert_eq!(
        conflicts(&report),
        BTreeSet::from([
            ("notes/changed.txt", "host_changed"),
            ("notes/locked.txt", "host_changed"),
            ("notes/nested", "symlink"),
            ("notes/protected.git/hooks", "protected"),
            ("notes/replaced.txt", "replaced"),
            ("notes/stamped.txt", "hard_link"),
        ])
    );
    drop(locked);
    assert_eq!(
        disk::read(fixture.host("notes/changed.txt")).unwrap(),
        b"concurrent"
    );
    assert_eq!(
        disk::read(fixture.host("notes/replaced.txt")).unwrap(),
        b"old"
    );
    assert_eq!(
        disk::read(fixture.roots.app_data.join("stamped")).unwrap(),
        b"old"
    );
    assert!(!fixture.roots.app_data.join("escape.txt").exists());
    assert!(!fixture.host("notes/protected.git/hooks/new").exists());
}

#[test]
fn rejects_windows_name_aliases_and_rebound_workspace() {
    for name in [
        "names:stream",
        "CON.txt",
        "LPT²",
        "..",
        "name. ",
        ".private",
        "dir\\file",
    ] {
        assert!(!fs::safe_name(name));
    }
    assert!(fs::safe_name("한글 research.txt"));
    let mut fixture = Fixture::new();
    let moved = fixture._temp.path().join("moved");
    let mut prepared = prepare(&fixture.roots).unwrap();
    disk::write(guest(&prepared, "outputs/result.txt"), b"generated").unwrap();
    assert_eq!(
        disk::rename(&fixture.roots.workspace, &moved)
            .unwrap_err()
            .raw_os_error(),
        Some(32)
    );
    // Release the native leases to exercise the independent Python writeback
    // identity check across an actual directory replacement.
    fixture.roots.workspace_anchor = None;
    prepared.source.as_mut().unwrap().roots.workspace_anchor = None;
    disk::rename(&fixture.roots.workspace, &moved).unwrap();
    disk::create_dir(&fixture.roots.workspace).unwrap();
    let report = prepared.writeback().unwrap();
    assert!(report.changed.is_empty());
    assert_eq!(conflicts(&report), BTreeSet::from([(".", "replaced")]));
    assert!(!fixture.host("outputs").exists());
}

fn junction(link: &Path, target: &Path) {
    let output = Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/j"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "failed to create junction: {:?}",
        output
    );
}

#[test]
fn late_round_taint_follows_copied_and_renamed_file_digests() {
    let fixture = Fixture::new();
    disk::write(fixture.host("notes/clean.txt"), b"clean").unwrap();
    let mut prepared = prepare(&fixture.roots).unwrap();
    assert!(!prepared.untrusted_inputs);
    // The broker can incorporate untrusted workbook and ledger input after
    // preparing an otherwise clean workspace snapshot.
    prepared.untrusted_inputs = true;
    disk::write(guest(&prepared, "notes/clean.txt"), b"tainted output").unwrap();
    let report = prepared.writeback().unwrap();
    assert_eq!(report.changed, ["notes/clean.txt"]);
    let original = fixture.host("notes/clean.txt");
    let copy = fixture.host("notes/copied.txt");
    let renamed = fixture.host("notes/renamed.txt");
    disk::copy(&original, &copy).unwrap();
    disk::rename(original, &renamed).unwrap();
    for path in [copy, renamed] {
        assert!(export_trust::contains_at(
            &fixture.roots.app_data,
            &hex::encode(hash(&disk::read(path).unwrap()))
        )
        .unwrap());
    }
}

#[test]
fn refuses_to_replace_a_file_with_a_mark_of_the_web_stream() {
    let fixture = Fixture::new();
    let original = fixture.host("notes/Tagged.txt");
    let zone = fixture.host("notes/Tagged.txt:Zone.Identifier");
    let marker = b"[ZoneTransfer]\r\nZoneId=3\r\n";
    disk::write(&original, b"original").unwrap();
    disk::write(&zone, marker).unwrap();
    let prepared = prepare(&fixture.roots).unwrap();
    assert_eq!(
        disk::read(guest(&prepared, "notes/Tagged.txt")).unwrap(),
        b"original"
    );
    disk::remove_file(guest(&prepared, "notes/Tagged.txt")).unwrap();
    disk::write(guest(&prepared, "notes/tagged.txt"), b"replacement").unwrap();
    let report = prepared.writeback().unwrap();
    assert!(report.changed.is_empty());
    assert_eq!(
        conflicts(&report),
        BTreeSet::from([("notes/tagged.txt", "protected")])
    );
    assert_eq!(disk::read(original).unwrap(), b"original");
    assert_eq!(disk::read(zone).unwrap(), marker);
}

#[test]
fn publishing_a_new_file_does_not_clobber_a_late_destination() {
    let fixture = Fixture::new();
    let notes = fixture.host("notes");
    let handles = fs::open_absolute(&notes).unwrap();
    let parent = handles.last().unwrap();
    let first = notes.join("first.txt");
    assert_eq!(
        publish(parent, "first.txt", None, b"guest", false).unwrap(),
        Published::Written
    );
    assert_eq!(disk::read(first).unwrap(), b"guest");

    let dst = notes.join("late.txt");
    disk::write(&dst, b"other writer").unwrap();
    assert_eq!(
        publish(parent, "late.txt", None, b"guest", false).unwrap(),
        Published::Conflict("host_changed")
    );
    assert_eq!(disk::read(&dst).unwrap(), b"other writer");
    assert_eq!(disk::read_dir(notes).unwrap().count(), 2);
}

#[test]
fn rejects_junction_grants_before_binding_and_replaced_grants_after_binding() {
    let mut fixture = Fixture::new();
    let outside = fixture._temp.path().join("outside");
    disk::create_dir(&outside).unwrap();
    disk::write(outside.join("secret.txt"), b"foreign").unwrap();
    let (scratch, attachments) = (&fixture.roots.scratch, &fixture.roots.attachments);
    // End the native grants before replacing their directories. Keep the
    // captured Python identities so the next snapshot must reject both.
    assert!(fixture.roots.scratch_anchor.take().is_some());
    assert!(fixture.roots.attachments_anchor.take().is_some());
    disk::remove_dir(scratch).unwrap();
    junction(scratch, &outside);
    disk::rename(attachments, fixture._temp.path().join("old-attachments")).unwrap();
    disk::create_dir(attachments).unwrap();
    disk::write(attachments.join("secret.txt"), b"replacement").unwrap();

    let prepared = prepare(&fixture.roots).unwrap();
    assert!(!prepared.snapshot_dir().join("scratch/secret.txt").exists());
    assert!(!prepared
        .snapshot_dir()
        .join("attachments/secret.txt")
        .exists());
    drop(prepared);

    disk::remove_file(attachments.join("secret.txt")).unwrap();
    disk::remove_dir(attachments).unwrap();
    junction(attachments, &outside);
    let roots = NativeRoots::new(
        &fixture.roots.workspace,
        &fixture.roots.global,
        &fixture.roots.app_data,
        &fixture.roots.loupist_data,
        scratch,
        attachments,
        None,
    );
    assert_eq!(
        scratch.canonicalize().unwrap(),
        attachments.canonicalize().unwrap()
    );
    assert!(roots.scratch_anchor.is_none());
    assert!(roots.attachments_anchor.is_none());
    assert!(roots.python_scratch.identity.is_none());
    assert!(roots.python_attachments.identity.is_none());
    let prepared = prepare(&roots).unwrap();
    assert!(!prepared.has_file_inputs);
    assert!(!prepared.snapshot_dir().join("scratch/secret.txt").exists());
    assert!(!prepared
        .snapshot_dir()
        .join("attachments/secret.txt")
        .exists());
}

#[test]
fn excludes_installation_and_selected_runtime_subtrees_on_input_and_writeback() {
    let fixture = Fixture::new();
    let paths = ["notes/install", "notes/dev-runtime", "notes/dev-worker"];
    for path in paths {
        disk::create_dir(fixture.host(path)).unwrap();
        disk::write(
            fixture.host(&format!("{path}/original")),
            b"immutable bundle",
        )
        .unwrap();
    }
    let protected = RuntimeProtection::new(paths.map(|path| fixture.host(path))).unwrap();
    let prepared = prepare_snapshot(&fixture.roots, protected, Staging::new().unwrap()).unwrap();
    for path in paths {
        assert!(!guest(&prepared, path).exists());
        disk::create_dir(guest(&prepared, path)).unwrap();
        disk::write(guest(&prepared, &format!("{path}/new")), b"untrusted").unwrap();
    }
    let report = prepared.writeback().unwrap();
    assert!(report.changed.is_empty());
    for path in paths {
        assert!(conflicts(&report).contains(&(path, "protected")));
        assert!(!fixture.host(&format!("{path}/new")).exists());
        assert_eq!(
            disk::read(fixture.host(&format!("{path}/original"))).unwrap(),
            b"immutable bundle"
        );
    }
    let protected = RuntimeProtection::new([&fixture.roots.workspace]).unwrap();
    let error = prepare_snapshot(&fixture.roots, protected, Staging::new().unwrap()).unwrap_err();
    assert!(error.message.contains("workspace overlaps"));
}

#[test]
fn overlapping_workspace_skips_current_and_stale_private_staging() {
    let fixture = Fixture::new();
    let staging = Staging::new_in(&fixture.roots.workspace).unwrap();
    let current = staging
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert!(current.starts_with('.'));
    disk::create_dir(fixture.host(".loupist-python-stale")).unwrap();
    disk::write(fixture.host(".loupist-python-stale/private.txt"), b"stale").unwrap();
    disk::write(fixture.host("notes/sample.txt"), b"authorized").unwrap();
    let prepared = prepare_snapshot(&fixture.roots, RuntimeProtection::default(), staging).unwrap();
    assert!(!guest(&prepared, &current).exists());
    assert!(!guest(&prepared, ".loupist-python-stale").exists());
    assert_eq!(
        disk::read(guest(&prepared, "notes/sample.txt")).unwrap(),
        b"authorized"
    );
    assert!(!prepared
        .writable_names()
        .iter()
        .any(|name| name == &current));
}

#[test]
fn an_import_binding_cannot_be_replaced_by_a_newly_canonicalized_workspace() {
    let mut fixture = Fixture::new();
    let declared = fixture.roots.workspace.clone();
    let imported = fixture
        .roots
        .python_workspace
        .identity
        .clone()
        .expect("original import identity");
    // A new run reopens the stored import after the previous run releases its pin.
    assert!(fixture.roots.workspace_anchor.take().is_some());
    disk::rename(&declared, fixture._temp.path().join("former workspace")).unwrap();
    disk::create_dir(&declared).unwrap();
    disk::write(declared.join("foreign.txt"), b"new directory").unwrap();
    let roots = NativeRoots::new(
        &declared,
        &fixture.roots.global,
        &fixture.roots.app_data,
        &fixture.roots.loupist_data,
        &fixture.roots.scratch,
        &fixture.roots.attachments,
        None,
    )
    .with_python_workspace(&declared, Some(imported));
    assert!(prepare(&roots)
        .unwrap_err()
        .message
        .contains("workspace changed"));
}

#[test]
fn allows_non_content_indexed_and_case_only_replaced_files_without_blocking_open_untouched_files() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        SetFileAttributesW, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
    };
    let fixture = Fixture::new();
    let report_path = fixture.host("notes/Report.csv");
    let untouched_path = fixture.host("notes/Untouched.xlsx");
    disk::write(&report_path, b"old,1").unwrap();
    disk::write(&untouched_path, b"keep").unwrap();
    let wide: Vec<u16> = report_path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    assert_ne!(
        unsafe { SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_NOT_CONTENT_INDEXED) },
        0
    );

    let prepared = prepare(&fixture.roots).unwrap();
    let source = prepared.source.as_ref().unwrap();
    let requested = fixture.host("notes/report.csv");
    assert!(source.writable_path(&requested, report_path.file_name()));
    assert!(!source.writable_path(&fixture.host(".loupist"), report_path.file_name()));
    // Untouched file held open without FILE_SHARE_WRITE does not produce a false conflict.
    use std::os::windows::fs::OpenOptionsExt;
    let _open_untouched = disk::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ)
        .open(&untouched_path)
        .unwrap();
    // Case-only replacement (`Report.csv` -> `report.csv`) matches original FileStamp.
    disk::remove_file(guest(&prepared, "notes/Report.csv")).unwrap();
    disk::write(guest(&prepared, "notes/report.csv"), b"new,2").unwrap();
    let report = prepared.writeback().unwrap();
    assert!(conflicts(&report).is_empty(), "{:?}", conflicts(&report));
    assert_eq!(report.changed, ["notes/report.csv"]);
    let updated_path = fixture.host("notes/report.csv");
    assert_eq!(disk::read(&updated_path).unwrap(), b"new,2");
    // Admitted non-content-indexed attribute must be preserved across writeback.
    use std::os::windows::fs::MetadataExt;
    assert_ne!(
        disk::metadata(&updated_path).unwrap().file_attributes()
            & FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
        0,
        "expected FILE_ATTRIBUTE_NOT_CONTENT_INDEXED to survive writeback"
    );
}

#[test]
fn offline_files_are_omitted_from_snapshot_inputs() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_ATTRIBUTE_OFFLINE};
    let fixture = Fixture::new();
    let offline_path = fixture.host("notes/cloud-only.txt");
    let local_path = fixture.host("notes/local.txt");
    disk::write(&offline_path, b"cloud bytes").unwrap();
    disk::write(&local_path, b"local bytes").unwrap();
    let wide: Vec<u16> = offline_path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    assert_ne!(
        unsafe { SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_OFFLINE) },
        0
    );
    let prepared = prepare(&fixture.roots).unwrap();
    assert!(!guest(&prepared, "notes/cloud-only.txt").exists());
    assert_eq!(
        disk::read(guest(&prepared, "notes/local.txt")).unwrap(),
        b"local bytes"
    );
}

#[test]
fn source_reconciliation_respects_parent_case_sensitivity_for_distinct_siblings_and_aliases() {
    let fixture = Fixture::new();
    let root_id = fs::info(
        fs::open_absolute(&fixture.roots.workspace)
            .unwrap()
            .last()
            .unwrap(),
    )
    .unwrap()
    .identity;
    let id_a = Identity {
        volume: 1,
        index: 101,
        created: 1,
    };
    let id_b = Identity {
        volume: 1,
        index: 202,
        created: 2,
    };
    let mut dirs = BTreeMap::new();
    dirs.insert("Research".into(), id_a);
    dirs.insert("RESEARCH".into(), id_b);
    let mut files = BTreeMap::new();
    files.insert(
        "Research/Note.md".into(),
        FileStamp {
            identity: id_a,
            digest: hash(b"upper"),
        },
    );
    files.insert(
        "RESEARCH/Note.md".into(),
        FileStamp {
            identity: id_b,
            digest: hash(b"caps"),
        },
    );

    // Case-sensitive parent keeps `Research` and `RESEARCH` distinct and never folds missing files.
    let mut cs_dirs = BTreeMap::new();
    cs_dirs.insert(String::new(), true);
    cs_dirs.insert("Research".into(), true);
    cs_dirs.insert("RESEARCH".into(), true);
    let cs_source = Source {
        roots: fixture.roots.clone(),
        root: root_id,
        protected: BTreeSet::new(),
        runtime: RuntimeProtection::default(),
        private_staging: root_id,
        output_name: RESERVED_OUTPUTS.into(),
        files: files.clone(),
        dirs: dirs.clone(),
        case_sensitive_dirs: cs_dirs,
    };
    assert_eq!(
        cs_source.dir_entry("", "Research"),
        Some(("Research", &id_a))
    );
    assert_eq!(
        cs_source.dir_entry("", "RESEARCH"),
        Some(("RESEARCH", &id_b))
    );
    assert!(cs_source.dir_entry("", "research").is_none());
    assert!(cs_source.file_entry("Research", "note.md").is_none());
    assert_eq!(
        cs_source
            .file_entry("Research", "Note.md")
            .map(|(_, stamp)| stamp.digest),
        Some(hash(b"upper"))
    );

    // Case-insensitive parent folds `research` -> `Research` and `note.md` -> `Note.md`.
    let mut ci_dirs = BTreeMap::new();
    ci_dirs.insert("notes".into(), id_a);
    let mut ci_files = BTreeMap::new();
    ci_files.insert(
        "notes/Note.md".into(),
        FileStamp {
            identity: id_a,
            digest: hash(b"lower"),
        },
    );
    let mut ci_flags = BTreeMap::new();
    ci_flags.insert(String::new(), false);
    ci_flags.insert("notes".into(), false);
    let ci_source = Source {
        roots: fixture.roots.clone(),
        root: root_id,
        protected: BTreeSet::new(),
        runtime: RuntimeProtection::default(),
        private_staging: root_id,
        output_name: RESERVED_OUTPUTS.into(),
        files: ci_files,
        dirs: ci_dirs,
        case_sensitive_dirs: ci_flags,
    };
    assert_eq!(ci_source.dir_entry("", "NOTES"), Some(("notes", &id_a)));
    assert_eq!(
        ci_source
            .file_entry("notes", "note.md")
            .map(|(_, stamp)| stamp.digest),
        Some(hash(b"lower"))
    );

    assert!(cs_source.parent_is_case_sensitive("unrecorded_parent"));

    // Real NTFS case-insensitive alias test: workspace root case variant still resolves and edits cleanly.
    let alias_path = fixture
        .roots
        .workspace
        .to_string_lossy()
        .replace("research", "RESEARCH");
    disk::write(fixture.host("notes/alias.txt"), b"initial").unwrap();
    let _ = fs::directory_is_case_sensitive(
        fs::open_absolute(&fixture.roots.workspace)
            .unwrap()
            .last()
            .unwrap(),
    )
    .unwrap();
    let alias_roots = NativeRoots::new(
        Path::new(&alias_path),
        &fixture.roots.global,
        &fixture.roots.app_data,
        &fixture.roots.loupist_data,
        &fixture.roots.scratch,
        &fixture.roots.attachments,
        None,
    );
    let prepared = prepare(&alias_roots).unwrap();
    assert_eq!(
        disk::read(guest(&prepared, "notes/alias.txt")).unwrap(),
        b"initial"
    );

    // Case-sensitive guest staging & writeback case-collision check: if the host folder is
    // case-insensitive and the guest creates distinct case siblings (e.g. `cs/Note.csv` and
    // `cs/note.csv` when per-directory case sensitivity succeeds on guest), writeback refuses both.
    let outputs_host = fixture.host("outputs");
    disk::create_dir_all(&outputs_host).unwrap();
    let prepared_cs = prepare(&fixture.roots).unwrap();
    let guest_ws = fs::open_absolute(&prepared_cs.snapshot_dir().join("workspace")).unwrap();
    let guest_ws_dir = guest_ws.last().unwrap();
    if let Ok((guest_cs_dir, true)) =
        fs::make_directory_with_case(guest_ws_dir, "outputs".as_ref(), true, false)
    {
        fs::create_file_with_case(&guest_cs_dir, "Case.csv".as_ref(), None, true)
            .unwrap()
            .write_all(b"upper")
            .unwrap();
        fs::create_file_with_case(&guest_cs_dir, "case.csv".as_ref(), None, true)
            .unwrap()
            .write_all(b"lower")
            .unwrap();
        let report = prepared_cs.writeback().unwrap();
        assert!(
            report
                .conflicts
                .iter()
                .any(|c| c.reason == "case_collision"),
            "{:?}",
            report
                .conflicts
                .iter()
                .map(|c| (&c.path, c.reason))
                .collect::<Vec<_>>()
        );
        assert!(!outputs_host.join("Case.csv").exists());
        assert!(!outputs_host.join("case.csv").exists());
    }
}

#[test]
fn staging_preserves_both_directions_of_case_sensitivity_inheritance() {
    let fixture = Fixture::new();
    let cs_dir_path = fixture.host("cs_dir");
    disk::create_dir(&cs_dir_path).unwrap();
    let ws_handles = fs::open_workspace_absolute(&fixture.roots.workspace).unwrap();
    let ws_dir = ws_handles.last().unwrap();
    let ws_cs = fs::directory_is_case_sensitive(ws_dir).unwrap_or(false);
    let cs_dir = fs::open_directory_for_case_update(ws_dir, "cs_dir".as_ref(), ws_cs).unwrap();
    if !matches!(fs::set_directory_case_sensitive(&cs_dir, true), Ok(true)) {
        // Skip the live NTFS direction test on volumes that disable per-directory case sensitivity.
        return;
    }

    // Direction 1: CI workspace root -> explicitly CS child (`cs_dir`).
    let mut upper = fs::create_file_with_case(&cs_dir, "Report.txt".as_ref(), None, true).unwrap();
    upper.write_all(b"upper").unwrap();
    let mut lower = fs::create_file_with_case(&cs_dir, "report.txt".as_ref(), None, true).unwrap();
    lower.write_all(b"lower").unwrap();

    // Direction 2: CS `cs_dir` parent -> explicitly CI child (`ci_child`).
    let (ci_child, ci_child_cs) =
        fs::make_directory_with_case(&cs_dir, "ci_child".as_ref(), false, true).unwrap();
    assert!(!ci_child_cs);
    assert!(!fs::directory_is_case_sensitive(&ci_child).unwrap());
    let mut data_file =
        fs::create_file_with_case(&ci_child, "Data.CSV".as_ref(), None, false).unwrap();
    data_file.write_all(b"case-insensitive-body").unwrap();
    drop((upper, lower, data_file, ci_child, cs_dir, ws_handles));

    let prepared = prepare(&fixture.roots).unwrap();
    let guest_cs_handles = fs::open_absolute(&guest(&prepared, "cs_dir")).unwrap();
    assert!(fs::directory_is_case_sensitive(guest_cs_handles.last().unwrap()).unwrap());
    assert_eq!(
        disk::read(guest(&prepared, "cs_dir/Report.txt")).unwrap(),
        b"upper"
    );
    assert_eq!(
        disk::read(guest(&prepared, "cs_dir/report.txt")).unwrap(),
        b"lower"
    );

    let guest_ci_handles = fs::open_absolute(&guest(&prepared, "cs_dir/ci_child")).unwrap();
    let guest_ci_dir = guest_ci_handles.last().unwrap();
    assert!(!fs::directory_is_case_sensitive(guest_ci_dir).unwrap());
    assert_eq!(
        disk::read(guest(&prepared, "cs_dir/ci_child/data.csv")).unwrap(),
        b"case-insensitive-body"
    );
}
