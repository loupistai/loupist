use super::*;

#[cfg(unix)]
mod shutdown {
    use super::*;
    use crate::process_lease::{confirm_process_group_exit, ProcessGroups, ProcessKind};
    use std::{os::unix::process::ExitStatusExt, process::Stdio, time::Duration};
    use tokio::io::{AsyncBufReadExt, BufReader};

    async fn stubborn_worker(
        state: &AppState,
        groups: &Arc<ProcessGroups>,
    ) -> (
        tokio::process::Child,
        crate::process_lease::OwnedProcessGroup,
    ) {
        let program = Path::new("/bin/bash");
        let mut command = tokio::process::Command::new(program);
        command
            .args(["-c", "trap '' TERM; sleep 30 & printf 'ready\n'; wait"])
            .stdout(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true);
        let (mut child, owned) = groups
            .spawn(|| {
                let child = command.spawn()?;
                let pid = child.id().unwrap();
                Ok((child, pid))
            })
            .unwrap();
        let mut line = String::new();
        tokio::time::timeout(
            Duration::from_secs(2),
            BufReader::new(child.stdout.take().unwrap()).read_line(&mut line),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(line.trim(), "ready");
        owned
            .register_lease(
                &state.artifacts.process_lease_dir,
                ProcessKind::Mcp,
                program,
            )
            .unwrap();
        (child, owned)
    }

    fn lease_count(state: &AppState) -> usize {
        std::fs::read_dir(&state.artifacts.process_lease_dir)
            .unwrap()
            .count()
    }

    #[tokio::test]
    async fn shutdown_kills_stubborn_support_groups_and_releases_leases() {
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_persistent_test(temporary.path().join("app-data"));
        let groups = Arc::new(ProcessGroups::default());
        let workers = [
            stubborn_worker(&state, &groups).await,
            stubborn_worker(&state, &groups).await,
        ];
        assert_eq!(lease_count(&state), 2);
        state
            .shutdown_with_budget(&groups, Duration::from_secs(1), Duration::from_secs(2))
            .await
            .unwrap();

        for (mut child, _owned) in workers {
            let pid = child.id().unwrap() as i32;
            assert!(confirm_process_group_exit(pid, Duration::ZERO)
                .await
                .is_confirmed());
            assert_eq!(child.wait().await.unwrap().signal(), Some(libc::SIGKILL));
        }
        assert_eq!(lease_count(&state), 0);
        assert!(groups
            .spawn::<()>(|| panic!("spawn after shutdown"))
            .is_err());
    }

    #[tokio::test]
    async fn shutdown_cancels_active_runs_and_waits_for_their_settlement() {
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temporary.path().join("app-data"));
        let mut registrations = [
            state
                .register_run(
                    "first".into(),
                    "loupist".into(),
                    RunKind::Chat,
                    RunTarget::ChatThread("first".into()),
                )
                .unwrap(),
            state
                .register_run(
                    "second".into(),
                    "loupist".into(),
                    RunKind::Chat,
                    RunTarget::ChatThread("second".into()),
                )
                .unwrap(),
        ];
        let groups = ProcessGroups::default();
        let shutdown =
            state.shutdown_with_budget(&groups, Duration::from_secs(1), Duration::from_secs(2));
        tokio::pin!(shutdown);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut shutdown)
                .await
                .is_err()
        );
        for run in &mut registrations {
            assert!(*run.cancel.borrow_and_update());
        }
        drop(registrations);
        shutdown.await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_deadline_stops_workers_before_their_active_runs_drain() {
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temporary.path().join("app-data"));
        let registration = state
            .register_run(
                "run".into(),
                "loupist".into(),
                RunKind::Chat,
                RunTarget::ChatThread("thread".into()),
            )
            .unwrap();
        let groups = Arc::new(ProcessGroups::default());
        let (mut child, owned) = stubborn_worker(&state, &groups).await;
        let pid = child.id().unwrap() as i32;
        let settle = async {
            assert!(confirm_process_group_exit(pid, Duration::from_secs(2))
                .await
                .is_confirmed());
            owned.disarm();
            assert_eq!(child.wait().await.unwrap().signal(), Some(libc::SIGKILL));
            assert!(*registration.cancel.borrow());
            drop(registration);
        };
        let (result, ()) = tokio::join!(
            state.shutdown_with_budget(&groups, Duration::from_millis(50), Duration::from_secs(2)),
            settle,
        );
        result.unwrap();
        assert_eq!(lease_count(&state), 0);
    }

    #[tokio::test]
    async fn shutdown_closes_folders_even_when_drain_fails() {
        let temporary = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temporary.path().join("app-data"));
        assert!(!state.store.folders_closed());
        state
            .exit_shutdown
            .set(Err(CommandError::internal("synthetic drain failure")))
            .unwrap();

        let err = state.shutdown().await.unwrap_err();
        assert_eq!(err.code, "internal");
        assert!(state.store.folders_closed());
    }
}

#[test]
fn development_build_isolated_from_installed_app_data() {
    let user_home = PathBuf::from("user-home");

    assert_eq!(
        app_data_dir_for_build(user_home.clone(), PRODUCTION_APP_IDENTIFIER),
        user_home.join(".loupist/development")
    );
    assert_eq!(
        app_data_dir_for_build(user_home.clone(), "com.monarchjuno.loupist.manual.research"),
        user_home.join(".loupist/profiles/com.monarchjuno.loupist.manual.research")
    );
}

#[tokio::test]
async fn restart_fixture_waits_for_final_instance_owner() {
    use std::time::Duration;

    let temporary = tempfile::tempdir().unwrap();
    let app_data = temporary.path().join("app-data");
    let state = AppState::for_test(app_data.clone());
    let finishing_turn = state.clone();
    let closing = state.close_after_turns_for_restart_test();
    tokio::pin!(closing);

    assert!(
        tokio::time::timeout(Duration::from_millis(20), closing.as_mut())
            .await
            .is_err()
    );
    assert!(is_app_instance_conflict(
        &AppInstanceLock::acquire(&app_data).err().unwrap()
    ));

    drop(finishing_turn);
    tokio::time::timeout(Duration::from_secs(1), closing)
        .await
        .expect("restart did not observe the final owner leaving");
    let _restarted = AppState::for_test(app_data);
}

#[test]
fn hidden_models_are_rejected_before_pi_execution() {
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_test(temporary.path().join("app-data"));
    state.set_model_visible("fixture", false).unwrap();

    let error = state
        .pi_execution("fixture", "off", &std::collections::BTreeMap::new())
        .err()
        .unwrap();
    assert!(error.to_string().contains("hidden from Chat"));
}

#[cfg(feature = "e2e")]
#[test]
fn e2e_app_data_requires_an_explicit_absolute_root() {
    let absolute = std::env::current_dir().unwrap().join("isolated-e2e");

    assert!(e2e_app_data_dir(None).is_err());
    assert!(e2e_app_data_dir(Some(PathBuf::from("relative"))).is_err());
    assert_eq!(e2e_app_data_dir(Some(absolute.clone())).unwrap(), absolute);
}

#[cfg(unix)]
#[test]
fn app_data_paths_are_derived_from_one_canonical_root() {
    let temporary = tempfile::tempdir().unwrap();
    let actual_parent = temporary.path().join("actual");
    ensure_private_directory(&actual_parent).unwrap();
    let alias_parent = temporary.path().join("alias");
    std::os::unix::fs::symlink(&actual_parent, &alias_parent).unwrap();
    let requested = alias_parent.join("app-data");

    let state = AppState::for_test(requested.clone());

    assert_eq!(
        state.artifacts.app_data_dir,
        requested.canonicalize().unwrap()
    );
    assert!(state
        .artifacts
        .process_lease_dir
        .starts_with(&state.artifacts.app_data_dir));
    assert!(!state
        .artifacts
        .app_data_dir
        .join("finance-snapshots")
        .exists());
}

#[cfg(target_os = "macos")]
#[test]
fn transient_broker_socket_fits_macos_unix_path_limit() {
    use std::os::unix::ffi::OsStrExt;

    let socket = transient_broker_directory().join(format!("{}.sock", "0".repeat(32)));
    assert!(socket.starts_with("/tmp"));
    assert!(socket.as_os_str().as_bytes().len() < 104);
}

#[cfg(unix)]
#[test]
fn transient_broker_directory_is_scoped_to_the_effective_user() {
    assert_eq!(
        transient_broker_directory()
            .file_name()
            .unwrap()
            .to_string_lossy(),
        format!("loupist-{}", unsafe { libc::geteuid() })
    );
}

#[test]
fn app_data_is_owned_by_only_one_live_instance() {
    let temporary = tempfile::tempdir().unwrap();
    ensure_private_directory(temporary.path()).unwrap();
    let first = AppInstanceLock::acquire(temporary.path()).unwrap();
    let conflict = AppInstanceLock::acquire(temporary.path()).err().unwrap();
    assert!(is_app_instance_conflict(&conflict));
    drop(first);
    AppInstanceLock::acquire(temporary.path()).unwrap();
}

#[cfg(unix)]
#[test]
fn final_instance_owner_releases_lock_with_an_inherited_file_handle() {
    let temporary = tempfile::tempdir().unwrap();
    let first = AppInstanceLock::acquire(temporary.path()).unwrap();
    let inherited = first._file.try_clone().unwrap();
    drop(first);
    let second = AppInstanceLock::acquire(temporary.path()).unwrap();
    assert!(is_app_instance_conflict(
        &AppInstanceLock::acquire(temporary.path()).err().unwrap()
    ));
    drop(inherited);
    drop(second);
}

#[test]
fn deletion_quarantine_blocks_runs_and_writes_until_cleared() {
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_test(temporary.path().to_path_buf());
    state.quarantine_loupist("loupist-a", QuarantineSource::Deletion, "pending deletion");
    assert_eq!(state.loupist_access("loupist-a"), LoupistAccess::Hidden);
    assert_eq!(
        state
            .ensure_loupist_available("loupist-a")
            .unwrap_err()
            .code,
        "loupist_storage_unavailable"
    );
    assert_eq!(
        state
            .register_run(
                "run-a".into(),
                "loupist-a".into(),
                RunKind::Chat,
                RunTarget::ChatThread("chat-a".into())
            )
            .unwrap_err()
            .code,
        "loupist_storage_unavailable"
    );
    assert_eq!(
        state
            .register_run(
                "write-a".into(),
                "loupist-a".into(),
                RunKind::MemoryWrite,
                RunTarget::MemoryWriteSession("write-a".into())
            )
            .err()
            .unwrap()
            .code,
        "loupist_storage_unavailable"
    );
    state.clear_loupist_quarantine("loupist-a", QuarantineSource::Deletion);
    assert_eq!(
        state.loupist_access("loupist-a"),
        LoupistAccess::Visible(LoupistAvailability::Available)
    );
    state.ensure_loupist_available("loupist-a").unwrap();
}

#[cfg(windows)]
#[test]
fn live_instance_lock_cannot_be_replaced() {
    let temporary = tempfile::tempdir().unwrap();
    ensure_private_directory(temporary.path()).unwrap();
    let lock = AppInstanceLock::acquire(temporary.path()).unwrap();
    let lock_path = temporary.path().join("loupist.instance.lock");
    let conflict = AppInstanceLock::acquire(temporary.path()).err().unwrap();
    assert!(is_app_instance_conflict(&conflict));
    assert!(std::fs::remove_file(&lock_path).is_err());
    drop(lock);
    std::fs::remove_file(lock_path).unwrap();
}

#[cfg(unix)]
#[test]
fn test_state_hardens_app_data_children_and_lock() {
    use std::os::unix::fs::PermissionsExt;

    let temporary = tempfile::tempdir().unwrap();
    let app_data = temporary.path().join("app");
    let state = AppState::for_test(app_data.clone());
    assert_eq!(
        std::fs::metadata(&app_data).unwrap().permissions().mode() & 0o777,
        0o700
    );
    for child in ["brokers", "pi", "runs", "process-leases"] {
        assert_eq!(
            std::fs::metadata(app_data.join(child))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
    assert_eq!(
        std::fs::metadata(app_data.join("loupist.instance.lock"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    drop(state);
}

#[test]
fn opening_a_foreign_schema_fails_without_overwriting_the_database() {
    let temporary = tempfile::tempdir().unwrap();
    let directory = temporary.path().join("app-data");
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("loupist.sqlite3");
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .execute_batch(&format!(
            "CREATE TABLE sentinel (value TEXT NOT NULL) STRICT;\
             INSERT INTO sentinel (value) VALUES ('preserve-me');\
             PRAGMA user_version = {};",
            crate::store::STORE_SCHEMA_VERSION
        ))
        .unwrap();
    drop(connection);

    assert!(open_app_store(&path).is_err());

    let connection = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        connection
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        crate::store::STORE_SCHEMA_VERSION
    );
    assert_eq!(
        connection
            .query_row("SELECT value FROM sentinel", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        "preserve-me"
    );
}

#[test]
fn an_earlier_build_catalog_is_set_aside_and_the_app_starts_fresh() {
    let temporary = tempfile::tempdir().unwrap();
    let path = temporary.path().join("catalog.sqlite3");
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .execute_batch(&format!(
            "CREATE TABLE sentinel (value TEXT NOT NULL) STRICT; PRAGMA user_version = {}; PRAGMA application_id = {};",
            1,          // the first store schema
            0x4755_5255 // the store's SQLite application id
        ))
        .unwrap();
    drop(connection);
    let (_store, fresh) = super::open_app_store(&path).unwrap();
    assert!(fresh);
    let set_aside: Vec<_> = std::fs::read_dir(temporary.path())
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.starts_with("catalog.sqlite3.earlier-"))
        .collect();
    assert_eq!(set_aside.len(), 1, "{set_aside:?}");
}

#[test]
fn an_earlier_catalog_hands_its_environment_identity_to_the_fresh_one() {
    let temporary = tempfile::tempdir().unwrap();
    let path = temporary.path().join("catalog.sqlite3");
    let environment = uuid::Uuid::new_v4().to_string();
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .execute_batch(&format!(
            "CREATE TABLE host_environment (id INTEGER PRIMARY KEY CHECK(id=1), environment_id TEXT NOT NULL) STRICT;
             INSERT INTO host_environment VALUES (1, '{environment}');
             PRAGMA user_version = {}; PRAGMA application_id = {};",
            crate::store::STORE_BASELINE_VERSION - 1,
            crate::store::STORE_APPLICATION_ID
        ))
        .unwrap();
    drop(connection);
    let (store, fresh) = super::open_app_store(&path).unwrap();
    assert!(fresh);
    // Keychain items are keyed by this identity, so they stay reachable.
    assert_eq!(store.initialize_host_environment().unwrap(), environment);
}

#[test]
fn a_newer_catalog_is_refused_with_a_dialog_and_left_untouched() {
    let temporary = tempfile::tempdir().unwrap();
    let path = temporary.path().join("catalog.sqlite3");
    drop(SqliteStore::open_catalog(&path).unwrap());
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(&format!(
            "PRAGMA user_version = {};",
            crate::store::STORE_SCHEMA_VERSION + 1
        ))
        .unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let error = super::open_app_store(&path).err().unwrap();
    assert_eq!(error.code, super::CATALOG_NEWER_VERSION);
    let (title, body) = super::startup_notice(&error);
    assert_eq!(title, "Loupist can't open your data");
    assert!(body.contains("newer version of Loupist"), "{body}");
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    let siblings = std::fs::read_dir(temporary.path())
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.contains(".earlier-") || name.contains(".upgrade-backup-"))
        .count();
    assert_eq!(siblings, 0);
}

#[test]
fn launch_appearance_reads_the_existing_profile_before_the_first_document() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join("config.toml"),
        "[appearance]\ntheme = 'dark'\nlanguage = 'ko'",
    )
    .unwrap();
    let mut window = tauri::utils::config::WindowConfig::default();
    super::apply_launch_appearance(&mut window, Some(root.path()));
    assert_eq!(window.url, tauri::WebviewUrl::App("#launch=dark,ko".into()));
    assert_eq!(
        window.background_color,
        Some(tauri::window::Color(17, 17, 22, 255))
    );
}

#[test]
fn other_startup_failures_offer_a_native_recovery_instruction() {
    let (_, body) = super::startup_notice(&CommandError::internal("Storage unavailable"));
    assert!(body.contains("Storage unavailable"));
    assert!(body.contains("Reopen Loupist"));
}

#[test]
fn google_antigravity_offered_models_persist_visibility_through_catalog_view() {
    let temporary = tempfile::tempdir().unwrap();
    let app_data = temporary.path().join("app-data");
    let state = AppState::for_test(app_data.clone());
    let runtime = app_data.join("official-clients/google-personal");
    crate::fs::artifact_trust::ensure_private_directory(&runtime).unwrap();
    let models_path = runtime.join("connected-models.json");
    std::fs::write(
        &models_path,
        r#"[{"id":"gemini-2.5-pro","name":"Gemini 2.5 Pro"},{"id":"gemini-2.5-flash","name":"Gemini 2.5 Flash"}]"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&models_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    let profile = "google-antigravity/gemini-2.5-pro";
    state.set_model_visible(profile, false).unwrap();
    let hidden = state.model_catalog_view().unwrap().hidden_model_profile_ids;
    assert!(hidden.contains(&profile.to_string()), "{hidden:?}");

    state.set_model_visible(profile, true).unwrap();
    let restored = state.model_catalog_view().unwrap().hidden_model_profile_ids;
    assert!(!restored.contains(&profile.to_string()), "{restored:?}");

    assert!(state
        .set_model_visible("google-antigravity/unknown", false)
        .is_err());

    // S7: Google Antigravity models never resolve onto the Pi backend.
    assert!(state
        .pi_execution(profile, "off", &std::collections::BTreeMap::new())
        .is_err());
    assert!(state
        .chat_execution(profile, "off", &std::collections::BTreeMap::new())
        .is_ok());
}

#[test]
fn google_antigravity_batch_visibility_hides_and_shows_all_models() {
    let temporary = tempfile::tempdir().unwrap();
    let app_data = temporary.path().join("app-data");
    let state = AppState::for_test(app_data.clone());
    let runtime = app_data.join("official-clients/google-personal");
    crate::fs::artifact_trust::ensure_private_directory(&runtime).unwrap();
    let models_path = runtime.join("connected-models.json");
    std::fs::write(
        &models_path,
        r#"[{"id":"gemini-2.5-pro","name":"Gemini 2.5 Pro"},{"id":"gemini-2.5-flash","name":"Gemini 2.5 Flash"}]"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&models_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    let pro = "google-antigravity/gemini-2.5-pro".to_string();
    let flash = "google-antigravity/gemini-2.5-flash".to_string();
    let hide_all = crate::commands::ProviderModelsVisibilityRequest {
        provider: crate::commands::provider_runtimes::google::PROVIDER.into(),
        visible_in_chat: false,
    };
    assert!(crate::commands::set_provider_models_visibility_in(&state, &hide_all).unwrap());
    let hidden = state.model_catalog_view().unwrap().hidden_model_profile_ids;
    assert!(hidden.contains(&pro), "{hidden:?}");
    assert!(hidden.contains(&flash), "{hidden:?}");

    let show_all = crate::commands::ProviderModelsVisibilityRequest {
        provider: crate::commands::provider_runtimes::google::PROVIDER.into(),
        visible_in_chat: true,
    };
    assert!(crate::commands::set_provider_models_visibility_in(&state, &show_all).unwrap());
    let restored = state.model_catalog_view().unwrap().hidden_model_profile_ids;
    assert!(!restored.contains(&pro), "{restored:?}");
    assert!(!restored.contains(&flash), "{restored:?}");

    // Direct batch call succeeds for offered Google profiles and rejects unknown ones.
    state
        .set_models_visible(&[pro.clone(), flash.clone()], false)
        .unwrap();
    let direct_hidden = state.model_catalog_view().unwrap().hidden_model_profile_ids;
    assert!(direct_hidden.contains(&pro), "{direct_hidden:?}");
    assert!(direct_hidden.contains(&flash), "{direct_hidden:?}");
    assert_eq!(
        state
            .set_models_visible(&["google-antigravity/unknown".into()], false)
            .unwrap_err()
            .code,
        "not_found"
    );
    assert_eq!(
        crate::commands::set_provider_models_visibility_in(
            &state,
            &crate::commands::ProviderModelsVisibilityRequest {
                provider: "not-a-provider".into(),
                visible_in_chat: false,
            },
        )
        .unwrap_err()
        .code,
        "not_found"
    );
}
