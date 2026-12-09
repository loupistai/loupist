use super::*;
#[cfg(unix)]
use crate::commands::chat_runtime::chat_send;
use crate::{providers::catalog::ExecutionModelLock, test_fixtures::chat_message};
use tauri::Manager;

const TURN_ENVELOPE: &str = r#"{"live_time":{"current_date_utc":"2026-08-10"}}"#;

pub(in crate::commands) fn send_request(
    run_id: &str,
    loupist_id: &str,
    thread_id: &str,
    prompt: &str,
) -> ChatSendRequest {
    ChatSendRequest {
        plan_provider: None,
        deep_research: None,
        run_id: run_id.into(),
        loupist_id: loupist_id.into(),
        thread_id: thread_id.into(),
        prompt: prompt.into(),
        use_memory: false,
        update_memory: false,
        as_of: None,
        model_profile_id: "fixture".into(),
        thinking_level: "medium".into(),
        run_options: Default::default(),
        mentioned_connection_ids: Vec::new(),
        attachments: Vec::new(),
        pins: Vec::new(),
        selected_artifact: None,
    }
}

fn attachment_input(filename: &str, media_type: &str, bytes: &[u8]) -> ChatAttachmentInput {
    ChatAttachmentInput {
        filename: filename.into(),
        media_type: media_type.into(),
        data_base64: BASE64.encode(bytes),
    }
}

fn stored_attachment(id: &str, filename: &str, media_type: &str, bytes: &[u8]) -> ChatAttachment {
    ChatAttachment {
        id: id.into(),
        filename: filename.into(),
        media_type: media_type.into(),
        size_bytes: bytes.len() as u64,
        content_sha256: sha256(bytes),
    }
}

pub(in crate::commands) fn pi_artifacts(
    executable: std::path::PathBuf,
    runtime_dir: std::path::PathBuf,
) -> crate::app::PiArtifacts {
    let agent_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("agent");
    crate::app::PiArtifacts {
        executable,
        runtime_dir,
        extension: agent_root.join("loupist-extension.mjs"),
        provider_extension: agent_root.join("loupist-provider-extension.mjs"),
        system_prompt: agent_root.join("SYSTEM.md"),
        provider: String::new(),
        model: String::new(),
        thinking_level: String::new(),
        run_options: Default::default(),
        provider_credential: None,
    }
}

pub(super) fn execution_model() -> ExecutionModelLock {
    ExecutionModelLock {
        profile_id: "openai-codex/gpt-5.6-luna".into(),
        name: "GPT-5.6 Luna".into(),
        provider: "openai-codex".into(),
        model: "gpt-5.6-luna".into(),
        thinking_level: "max".into(),
        run_options: Default::default(),
    }
}

fn mock_app(state: AppState) -> tauri::App<tauri::test::MockRuntime> {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    assert!(app.manage(state));
    app
}

#[test]
fn chat_pi_launch_config_keeps_a_private_stable_cwd_across_runs() {
    use crate::{
        chat::execution_session::ChatExecutionSession,
        commands::chat_runtime::{bind_chat_pi_session, chat_pi_launch_config},
        fs::secure_delete::SecureDeletionRoot,
    };

    let temporary = tempfile::tempdir().unwrap();
    let root =
        Arc::new(SecureDeletionRoot::open(&temporary.path().canonicalize().unwrap()).unwrap());
    let chat = chat("chat-stable-pi-cwd", "loupist-stable-pi-cwd", 1);
    let artifacts = pi_artifacts(
        temporary.path().join("pi"),
        temporary.path().join("pi-runtime"),
    );
    let app_data_dir = temporary.path().join("app-data");
    let session_id = "123e4567-e89b-42d3-a456-426614174111";
    let config = |session: &ChatExecutionSession, run: &str| {
        bind_chat_pi_session(
            chat_pi_launch_config(
                &artifacts,
                &app_data_dir,
                &chat.loupist_id,
                run,
                temporary.path().join(format!("{run}.sock")),
                format!("token-{run}"),
                session,
            ),
            session,
            session_id,
        )
        .unwrap()
    };
    let mut first = ChatExecutionSession::prepare(root.clone(), &chat).unwrap();
    let runtime_directory = first.runtime_working_directory().to_path_buf();
    std::fs::write(first.session_directory().join("cached.jsonl"), b"cached").unwrap();
    let first_config = config(&first, "run-a");
    first.wipe().unwrap();
    drop(first);
    let second = ChatExecutionSession::prepare(root, &chat).unwrap();
    let second_config = config(&second, "run-b");

    assert_eq!(first_config.working_dir, runtime_directory);
    assert_eq!(second_config.working_dir, runtime_directory);
    assert_eq!(first_config.runtime_working_dir(), runtime_directory);
    assert_ne!(
        first_config.runtime_working_dir(),
        first_config.agent_data_dir
    );
    assert_eq!(first_config.session, second_config.session);
    assert_eq!(first_config.session.as_ref().unwrap().id, session_id);
    assert_ne!(first_config.private_run_dir, second_config.private_run_dir);
    assert!(!second.session_directory().join("cached.jsonl").exists());
}

#[test]
fn chat_attachments_are_validated_extracted_and_bounded_before_persistence() {
    let bytes = b"Revenue quality improved.";
    let prepared =
        prepare_chat_attachments(&[attachment_input("notes.txt", "text/plain", bytes)]).unwrap();
    assert_eq!(prepared[0].bytes, bytes);
    assert_eq!(prepared[0].record.content_sha256, sha256(bytes));
    let workspace = std::path::Path::new("research");
    let prompt = super::super::attachments::attachment_prompt(
        "Cite the note.",
        workspace,
        &workspace.join(".loupist/attachments"),
        "chat",
        "turn",
        &prepared,
    );
    let (_, manifest) = prompt.split_once("<user_attachments>\n").unwrap();
    let (manifest, _) = manifest.split_once("\n</user_attachments>").unwrap();
    let manifest: serde_json::Value = serde_json::from_str(manifest).unwrap();
    assert_eq!(
        manifest[0]["workspace_capture"],
        serde_json::json!({
            "path": format!(".loupist/attachments/chat/turn/{}", prepared[0].record.id),
            "expected_sha256": sha256(bytes),
        })
    );
    match &prepared[0].extract_status {
        AttachmentExtractStatus::Extracted(extraction) => {
            assert_eq!(extraction.parts, vec![bytes.to_vec()])
        }
        other => panic!("expected extracted text, got {other:?}"),
    }
    let image =
        prepare_chat_attachments(&[attachment_input("chart.png", "image/png", &[1; 8])]).unwrap();
    assert!(matches!(
        image[0].extract_status,
        AttachmentExtractStatus::NotApplicable
    ));

    let too_many =
        vec![attachment_input("notes.txt", "text/plain", bytes); MAX_CHAT_ATTACHMENTS + 1];
    for refused in [
        vec![attachment_input("../escape.txt", "text/plain", bytes)],
        vec![attachment_input("invalid.txt", "text/plain", &[0xff, 0xfe])],
        vec![ChatAttachmentInput {
            data_base64: "not-base64".into(),
            ..attachment_input("notes.txt", "text/plain", bytes)
        }],
        vec![attachment_input(
            "huge.png",
            "image/png",
            &vec![2; MAX_CHAT_IMAGE_ATTACHMENT_BYTES + 1],
        )],
        too_many,
    ] {
        assert!(prepare_chat_attachments(&refused).is_err());
    }
}

/// A pasted image's type comes from its bytes, not from the clipboard's label;
/// an image whose bytes are no known raster keeps its declared type.
#[test]
fn an_image_attachment_takes_its_type_from_its_bytes() {
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, b'J', b'F'];
    let prepared = prepare_chat_attachments(&[
        attachment_input("Pasted image 2026-11-23 21.04.png", "image/jpeg", png),
        attachment_input("photo.png", "image/png", &jpeg),
        attachment_input("diagram.svg", "image/svg+xml", b"<svg/>"),
    ])
    .unwrap();
    let types: Vec<_> = prepared
        .iter()
        .map(|item| {
            (
                item.record.filename.as_str(),
                item.record.media_type.as_str(),
            )
        })
        .collect();
    assert_eq!(
        types,
        [
            ("Pasted image 2026-11-23 21.04.png", "image/png"),
            ("photo.png", "image/jpeg"),
            ("diagram.svg", "image/svg+xml"),
        ]
    );
    // The image limit and the generated name are the same as for any attached image.
    let over = prepare_chat_attachments(&[attachment_input(
        "Pasted image 2026-11-23 21.04.png",
        "image/png",
        &[png.as_slice(), &vec![0; MAX_CHAT_IMAGE_ATTACHMENT_BYTES]].concat(),
    )]);
    assert!(over.is_err());
}

/// Files up to 25 MB each are kept; a larger one is refused with a code the
/// composer words in the reader's language (B83).
#[test]
fn each_attachment_may_be_up_to_25_mb_and_a_larger_one_says_so() {
    const MB: usize = 1024 * 1024;
    let file =
        |size: usize| attachment_input("deck.bin", "application/octet-stream", &vec![7; size]);
    let kept = prepare_chat_attachments(&[file(25 * MB)]).unwrap();
    assert_eq!(kept[0].record.size_bytes, 25 * MB as u64);
    // More than the old 5 MB record limit, and several at once.
    let several = prepare_chat_attachments(&[file(6 * MB), file(6 * MB), file(6 * MB)]).unwrap();
    assert_eq!(several.len(), 3);
    let refused = prepare_chat_attachments(&[file(25 * MB + 1)])
        .err()
        .unwrap();
    assert_eq!(refused.code, "attachment_too_large");
    assert!(refused.message.contains("deck.bin"));
    // A payload too long to decode under the limit is refused before decoding.
    let oversized = ChatAttachmentInput {
        data_base64: "A".repeat(34 * MB + 8),
        ..attachment_input("deck.bin", "application/octet-stream", b"x")
    };
    assert_eq!(
        prepare_chat_attachments(&[oversized]).err().unwrap().code,
        "attachment_too_large"
    );
}

#[test]
fn chat_attachment_reads_are_bound_to_the_exact_file_digest() {
    let temporary = tempfile::tempdir().unwrap();
    let path = temporary.path().join("attachment-1");
    let bytes = b"exact attachment";
    fs::write(&path, bytes).unwrap();
    let attachment = stored_attachment("attachment-1", "notes.txt", "text/plain", bytes);

    assert_eq!(
        read_chat_attachment_file(&path, &attachment).unwrap(),
        bytes
    );
    #[cfg(unix)]
    {
        let link = temporary.path().join("attachment-link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(read_chat_attachment_file(&link, &attachment).is_err());
    }
    fs::write(&path, b"other attachment").unwrap();
    assert!(read_chat_attachment_file(&path, &attachment).is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn chat_immediate_abort_is_admitted_before_preflight_and_never_starts_pi() {
    use futures_util::FutureExt;

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "chat-abort-preflight");
    let mut state = AppState::for_test(temporary.path().join("app"));
    Arc::make_mut(&mut state.artifacts).pi = Some(pi_artifacts(
        temporary.path().join("must-not-start-pi"),
        temporary.path().join("unused-pi-runtime"),
    ));
    let profile = profile("loupist-chat-abort", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let chat = chat("chat-abort", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();

    let app = mock_app(state);
    let run_id = "chat-immediate-abort";
    let captured_app = app.handle().clone();
    let channel = Channel::new(move |body| {
        let event: serde_json::Value = body.deserialize().unwrap();
        if event["type"] == "started" {
            // Stop at the first event the renderer can observe.
            captured_app
                .state::<AppState>()
                .cancel_run(run_id, RunKind::Chat)
                .now_or_never()
                .expect("Stop admission does not wait for worker preflight")
                .expect("immediate Chat abort addresses the reserved run");
        }
        Ok(())
    });
    let started = chat_send(
        send_request(
            run_id,
            &profile.id,
            &chat.id,
            "This prompt must never reach Pi.",
        )
        .into(),
        channel,
        app.state(),
    )
    .await;
    assert_eq!(started.unwrap().run_id, run_id);

    let state = app.state::<AppState>();
    assert_eq!(state.run_coordinator.active_count(), 0);
    for directory in [
        &state.artifacts.broker_dir,
        &state.artifacts.process_lease_dir,
    ] {
        assert!(fs::read_dir(directory).unwrap().next().is_none());
    }
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    assert_eq!(stored.messages.len(), 2);
    assert_eq!(stored.messages[0].role, ChatRole::User);
    assert_eq!(stored.messages[1].status, ChatMessageStatus::Aborted);
}

#[tokio::test]
async fn chat_steer_accepts_research_guidance_and_refuses_the_running_bot() {
    use crate::chat::{control::chat_control_channel, home::home_thread_id};
    use crate::commands::chat_runtime::{chat_steer, deliver_fixture_chat_control};

    let temporary = tempfile::tempdir().unwrap();
    let app = mock_app(AppState::for_test(temporary.path().join("app")));
    let state = app.state::<AppState>();
    let profile = profile("loupist-steer", &temporary.path().join("workspace"), 1);
    seed_profile(&state.store, &profile);
    let home = home_thread_id(&profile.id);
    for thread_id in ["research-session", home.as_str()] {
        let thread = chat(thread_id, &profile.id, 1);
        state.store.create_chat(&thread).unwrap();
        let (handle, mut controls) = chat_control_channel();
        let run = state
            .register_chat_run(
                "active".into(),
                profile.id.clone(),
                thread.id.clone(),
                handle,
            )
            .unwrap();
        let request = ChatControlRequestDto {
            loupist_id: profile.id.clone(),
            thread_id: thread.id.clone(),
            client_id: "client-instruction".into(),
            expected_run_id: "active".into(),
            prompt: "Use last quarter".into(),
        };
        let command = chat_steer(request, app.state());
        tokio::pin!(command);
        let result = tokio::select! {
            result = &mut command => result,
            control = controls.recv() => {
                assert_ne!(thread_id, home, "chat_steer forwarded guidance to the running Bot");
                deliver_fixture_chat_control(&state.store, &profile.id, thread_id, control.unwrap()).unwrap();
                command.await
            }
        };
        let stored = state.store.get_chat(thread_id).unwrap().unwrap();
        if thread_id == home {
            let error = result.unwrap_err();
            assert_eq!(error.code, "invalid_request");
            let message = error.message.to_lowercase();
            assert!(
                ["send", "follow-up", "queue", "research session"]
                    .iter()
                    .any(|hint| message.contains(hint)),
                "{message}"
            );
            assert_eq!(stored, thread);
            assert!(controls.try_recv().is_none());
            assert!(!*run.cancel.borrow());
        } else {
            let receipt = result.unwrap();
            assert_eq!(stored.messages.len(), 1);
            assert_eq!(stored.messages[0].id, receipt.message_id);
            assert_eq!(stored.messages[0].content, "Use last quarter");
            assert!(stored.messages[0].steer);
        }
    }
}

#[test]
fn completed_chat_performance_survives_reload_and_matches_live_completion() {
    use crate::{
        commands::chat_runtime::{
            emit_completed_chat, recovered_canonical_completion, CanonicalCompletionExpectation,
        },
        domain::{ChatPerformance, ChatSessionCacheStatus},
        store::SqliteStore,
    };
    use std::sync::Mutex;

    let temporary = tempfile::tempdir().unwrap();
    let database = temporary.path().join("loupist.sqlite3");
    let store = SqliteStore::open(&database).unwrap();
    let profile = profile("loupist-recovered", &temporary.path().join("workspace"), 1);
    seed_profile(&store, &profile);
    let mut chat = chat("chat-recovered", &profile.id, 1);
    chat.title = "Recovered title".into();
    store.create_chat(&chat).unwrap();
    let expected = chat.clone();
    let execution_model = execution_model();
    let harness = agent_harness::snapshot("chat", &[], &[]).unwrap();
    let performance = ChatPerformance {
        setup_ms: 120,
        first_text_ms: Some(480),
        answer_text_ms: Some(600),
        generation_ms: 900,
        total_ms: 1_040,
        session_cache: ChatSessionCacheStatus::Warm,
        input_tokens: 320,
        output_tokens: 96,
        cache_read_tokens: 256,
        cache_write_tokens: 64,
        model_requests: None,
        cost_estimate: None,
    };
    chat.messages.push(ChatMessage {
        created_at_ms: 2,
        memory_revision: Some("memory-tree-revision".into()),
        execution_model: Some(execution_model.clone()),
        agent_harness: Some(harness.clone()),
        ..chat_message(
            "assistant-recovered",
            ChatRole::Assistant,
            "The canonical answer",
        )
    });
    chat.updated_at_ms = 2;
    let mut completed_message = None;
    store
        .replace_chat_with(&expected, &chat, |tx| {
            completed_message = Some(crate::commands::knowledge::write_chat_learning_report(
                tx,
                &chat,
                "assistant-recovered",
                false,
                Vec::new(),
                Vec::new(),
                Vec::new(),
                Vec::new(),
                &Default::default(),
                Some(performance.clone()),
                Vec::new(),
                None,
                Vec::new(),
                crate::agent_harness::interface::InterfaceLocale::English,
            )?);
            Ok(())
        })
        .unwrap();

    let events = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let captured_events = events.clone();
    let channel = Channel::new(move |body| {
        captured_events
            .lock()
            .unwrap()
            .push(body.deserialize().unwrap());
        Ok(())
    });
    emit_completed_chat(
        &channel.into(),
        "run-performance",
        &completed_message.unwrap(),
        None,
        &execution_model,
        &harness,
        performance.clone(),
        &Default::default(),
    );
    let live_performance = events
        .lock()
        .unwrap()
        .iter()
        .find(|event| event["type"] == "completed")
        .unwrap()["performance"]
        .clone();
    drop(store);
    let store = SqliteStore::open(&database).unwrap();

    let recover = |performance: &ChatPerformance| {
        recovered_canonical_completion(
            &store,
            &chat.id,
            "assistant-recovered",
            CanonicalCompletionExpectation {
                content: "The canonical answer",
                memory_revision: &Some("memory-tree-revision".into()),
                execution_model: &execution_model,
                agent_harness: &harness,
                performance,
                title: Some("Recovered title"),
            },
        )
    };
    let (message, title) = recover(&performance).unwrap();
    assert_eq!(message.status, ChatMessageStatus::Complete);
    assert_eq!(title.as_deref(), Some("Recovered title"));
    assert_eq!(message.performance.as_ref(), Some(&performance));
    let reloaded =
        super::super::types::chat_dto(&store.get_chat(&chat.id).unwrap().unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(&reloaded.messages[0].performance).unwrap(),
        live_performance
    );
    let mut mismatched = performance.clone();
    mismatched.cache_read_tokens += 1;
    assert!(recover(&mismatched).is_none());
}

#[tokio::test]
async fn failed_chat_yields_to_an_accepted_stop_even_when_persistence_fails() {
    use crate::commands::chat_runtime::{
        persist_or_emit_failed_chat_with_stop_precedence, ChatEventSink,
    };
    use std::sync::Mutex;

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "chat-stop-precedence");
    let state = AppState::for_test(temporary.path().join("app"));
    let profile = profile("loupist-stop-precedence", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let chat = chat("chat-stop-precedence", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();

    // The second thread does not exist, so its terminal reply cannot be persisted.
    for (run_id, thread_id) in [
        ("run-stored", chat.id.as_str()),
        ("run-missing", "missing-chat"),
    ] {
        let registration = state
            .register_run(
                run_id.into(),
                profile.id.clone(),
                RunKind::Chat,
                RunTarget::ChatThread(thread_id.into()),
            )
            .unwrap();
        state.cancel_run(run_id, RunKind::Chat).await.unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let sink = ChatEventSink::new(move |event| {
            captured.lock().unwrap().push(event);
            Ok(())
        });
        let started = persist_or_emit_failed_chat_with_stop_precedence(
            &state,
            &sink,
            run_id,
            thread_id,
            &format!("assistant-{run_id}"),
            None,
            execution_model(),
            agent_harness::snapshot("chat", &[], &[]).unwrap(),
            None,
        );
        assert_eq!(started.run_id, run_id);
        assert!(matches!(
            events.lock().unwrap().as_slice(),
            [ChatStreamEvent::Aborted { run_id: aborted }] if aborted == run_id
        ));
        drop(registration);
    }
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    assert_eq!(stored.messages.len(), 1);
    assert_eq!(stored.messages[0].status, ChatMessageStatus::Aborted);
}

#[cfg(unix)]
#[tokio::test]
async fn chat_activity_storage_failure_does_not_persist_a_user_turn() {
    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "chat-activity-storage-failure");
    let mut state = AppState::for_test(temporary.path().join("app"));
    Arc::make_mut(&mut state.artifacts).pi = Some(pi_artifacts(
        temporary.path().join("must-not-start-pi"),
        temporary.path().join("unused-pi-runtime"),
    ));
    let profile = profile("loupist-chat-activity-failure", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let chat = chat("chat-activity-failure", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();
    let runtime = state
        .artifacts
        .deletion_root
        .absolute_path(&Path::new("loupists").join(&profile.id))
        .unwrap();
    fs::create_dir_all(&runtime).unwrap();
    // A regular file in place of the activities directory must fail preflight.
    fs::write(runtime.join("activities"), b"occupied").unwrap();

    let app = mock_app(state);
    let result = chat_send(
        send_request(
            "chat-activity-storage-failure",
            &profile.id,
            &chat.id,
            "This request must fail before it enters the transcript.",
        )
        .into(),
        Channel::new(|_| Ok(())),
        app.state(),
    )
    .await;
    assert!(result.is_err());
    let state = app.state::<AppState>();
    assert_eq!(state.store.get_chat(&chat.id).unwrap(), Some(chat));
    assert_eq!(state.run_coordinator.active_count(), 0);
    assert!(fs::read_dir(&state.artifacts.broker_dir)
        .unwrap()
        .next()
        .is_none());
    assert_eq!(fs::read(runtime.join("activities")).unwrap(), b"occupied");
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
pub(in crate::commands) fn install_chat_rpc_fixture(
    state: &mut AppState,
    directory: &Path,
    source: &str,
) {
    let (executable, runtime_dir) =
        crate::commands::chat_fixture::install(directory, source).unwrap();
    Arc::make_mut(&mut state.artifacts).pi = Some(pi_artifacts(executable, runtime_dir));
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
pub(in crate::commands) async fn drain(state: &AppState) {
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        while state.run_coordinator.active_count() != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("fixture turn did not drain");
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn native_chat_skill_mentions_preserve_requested_memory_permissions() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "skill-authority");
    let mut state = AppState::for_test(temporary.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/native_activity_pi.py"),
    );
    let profile = profile("loupist-skill-authority", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let chat = chat("chat-skill-authority", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();

    for (index, (prompt, read, write)) in [
        (
            "$world $skill:lens inspect the supplied facts",
            false,
            false,
        ),
        ("$lens compare the method", true, false),
        ("$world inspect these facts", true, true),
    ]
    .into_iter()
    .enumerate()
    {
        let request = ChatSendRequest {
            use_memory: read,
            update_memory: write,
            ..send_request(
                &format!("skill-authority-{index}"),
                &profile.id,
                &chat.id,
                prompt,
            )
        };
        send_chat(request, ChatEventSink::new(|_| Ok(())), &state, None)
            .await
            .unwrap();
        drain(&state).await;
        let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
        assert_eq!(stored.memory_policy.use_memory, read);
        assert_eq!(stored.memory_policy.update_memory, write);
        assert_eq!(
            stored.messages.last().unwrap().status,
            ChatMessageStatus::Complete
        );
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn exhausted_busy_retries_record_the_failed_reply_event_and_run() {
    use crate::{
        commands::chat_runtime::{chat_retry_last, send_chat, ChatEventSink},
        domain::ChatFailureKind,
        runs::log::{run_logs_last_error, DiagnosticsRequest},
    };

    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    initialized_workspace(&workspace, "busy-retry");
    let mut state = AppState::for_test(root.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        root.path(),
        include_str!("fixtures/model_gone_pi.py"),
    );
    fs::write(root.path().join("rate-limited"), "").unwrap();
    let profile = profile("busy", &workspace, 1);
    seed_profile(&state.store, &profile);
    let chat = chat("chat-busy", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();
    let app = mock_app(state);
    let state = app.state::<AppState>();
    let prompt = "Compare the margins.";
    for attempt in 0..3 {
        if attempt > 0 {
            let replay = chat_retry_last(
                serde_json::from_value(
                    serde_json::json!({"loupist_id": profile.id, "thread_id": chat.id}),
                )
                .unwrap(),
                app.state(),
            )
            .unwrap();
            assert_eq!(serde_json::to_value(replay).unwrap()["prompt"], prompt);
        }
        let run = format!("busy-{attempt}");
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = events.clone();
        let sink = ChatEventSink::new(move |event| {
            captured.lock().unwrap().push(event);
            Ok(())
        });
        send_chat(
            send_request(&run, &profile.id, &chat.id, prompt),
            sink,
            &state,
            None,
        )
        .await
        .unwrap();
        drain(&state).await;
        assert!(matches!(
            events.lock().unwrap().last(),
            Some(ChatStreamEvent::Error {
                failure_kind: ChatFailureKind::RateLimited,
                ..
            })
        ));
        let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
        let thread = crate::commands::types::chat_dto(&stored).unwrap();
        assert_eq!(thread.messages.len(), 2);
        let reply = &thread.messages[1];
        assert_eq!(reply.status, ChatMessageStatus::Error);
        assert_eq!(reply.failure_kind, Some(ChatFailureKind::RateLimited));
        let last_error = run_logs_last_error(
            DiagnosticsRequest {
                loupist_id: Some(profile.id.clone()),
            },
            app.state(),
        )
        .unwrap()
        .unwrap();
        let record: serde_json::Value = serde_json::from_str(&last_error).unwrap();
        assert_eq!(record["runId"], run);
        assert_eq!(record["status"], "failed");
        assert_eq!(record["failureKind"], "rate_limited");
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
pub(super) fn install_model_gone_catalog(state: &AppState) {
    use crate::providers::catalog::ConfiguredModel;
    let auth = state.pi_agent_data_dir().unwrap().join("auth.json");
    crate::fs::artifact_trust::ensure_private_regular_file(&auth).unwrap();
    fs::write(
        &auth,
        r#"{"openai":{"type":"api_key","key":"fixture-not-a-real-key"}}"#,
    )
    .unwrap();
    let model = |id: &str, name: &str| ConfiguredModel {
        id: format!("openai/{id}"),
        name: name.into(),
        provider: "openai".into(),
        model: id.into(),
        input: vec!["text".into()],
        reasoning: true,
        context_window: 272_000,
        max_tokens: 32_000,
        thinking_levels: vec!["off".into(), "medium".into(), "high".into()],
        thinking_level_map: Default::default(),
        run_controls: vec![],
    };
    state
        .replace_provider_models(
            "openai",
            vec![
                model("gone-model", "Gone Model"),
                model("gpt-6.1-sol", "GPT-6.1 Sol"),
            ],
        )
        .unwrap();
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn a_gone_model_is_retried_once_on_auto_within_the_same_turn() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "model-gone");
    let mut state = AppState::for_test(temporary.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/model_gone_pi.py"),
    );
    fs::write(
        state.artifacts.app_data_dir.join("config.toml"),
        "[appearance]\nlanguage = 'ko'\ndisplay_currency = 'KRW'\n",
    )
    .unwrap();
    fs::write(
        temporary.path().join("retry-appearance.toml"),
        "[appearance]\nlanguage = 'en'\ndisplay_currency = 'JPY'\n",
    )
    .unwrap();
    install_model_gone_catalog(&state);
    let profile = profile("loupist-model-gone", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let mut chat = chat("chat-model-gone", &profile.id, 1);
    chat.messages.push(crate::test_fixtures::chat_message(
        "old-question",
        crate::domain::ChatRole::User,
        "Look at the prior year.",
    ));
    chat.messages.push(crate::test_fixtures::chat_message(
        "old-answer",
        crate::domain::ChatRole::Assistant,
        "Prior-year margins were 15%.",
    ));
    state.store.create_chat(&chat).unwrap();
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = events.clone();
    let sink = ChatEventSink::new(move |event| {
        seen.lock()
            .unwrap()
            .push(serde_json::to_value(&event).unwrap());
        Ok(())
    });
    let request = ChatSendRequest {
        model_profile_id: "openai/gone-model".into(),
        thinking_level: "high".into(),
        ..send_request("model-gone", &profile.id, &chat.id, "Compare the margins.")
    };
    send_chat(request, sink, &state, None).await.unwrap();
    drain(&state).await;

    // Exactly one retry, on the Auto model, inside the one turn.
    assert_eq!(
        fs::read_to_string(temporary.path().join("launches.txt")).unwrap(),
        "gone-model\ngpt-6.1-sol\n"
    );
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    assert_eq!(
        stored.messages.len(),
        4,
        "history plus one request and one answer"
    );
    let first = fs::read_to_string(temporary.path().join("gone-model-prompt.txt")).unwrap();
    let retry = fs::read_to_string(temporary.path().join("gpt-6.1-sol-prompt.txt")).unwrap();
    assert_eq!(first, retry);
    assert!(retry.contains("Prior-year margins were 15%."));
    assert!(retry.contains(r#""interface":{"display_currency":"KRW"}"#));
    let answer = stored.messages.last().unwrap();
    assert_eq!(answer.status, ChatMessageStatus::Complete);
    assert_eq!(answer.content, "Answered on Auto.");
    assert_eq!(
        answer.execution_model.as_ref().unwrap().profile_id,
        "openai/gpt-6.1-sol"
    );
    assert_eq!(answer.replaced_model.as_deref(), Some("Gone Model"));
    let events = events.lock().unwrap();
    assert!(events.iter().all(|event| event["type"] != "error"));
    let completed = events
        .iter()
        .find(|event| event["type"] == "completed")
        .unwrap();
    assert_eq!(completed["replaced_model"], "Gone Model");
    // Rust remembers the gone model; the next model refresh leaves it out.
    assert!(state
        .model_catalog()
        .unwrap()
        .resolve("openai/gone-model")
        .is_err());
    assert_eq!(
        state.store.gone_models("openai").unwrap(),
        ["openai/gone-model"]
    );
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn an_explicit_subscription_rejects_a_saved_key_before_admission() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};
    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "lost-plan");
    let mut state = AppState::for_test(temporary.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/model_gone_pi.py"),
    );
    install_model_gone_catalog(&state);
    let owner = profile("loupist-lost-plan", &workspace, 1);
    seed_profile(state.store.as_ref(), &owner);
    let thread = chat("chat-lost-plan", &owner.id, 1);
    state.store.create_chat(&thread).unwrap();
    let request = ChatSendRequest {
        model_profile_id: "openai/gone-model".into(),
        plan_provider: Some("openai".into()),
        ..send_request(
            "lost-plan",
            &owner.id,
            &thread.id,
            "Synthetic subscriber request.",
        )
    };
    let error = send_chat(request, ChatEventSink::new(|_| Ok(())), &state, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code.as_str(), "provider_unavailable");
    assert!(state
        .store
        .get_chat(&thread.id)
        .unwrap()
        .unwrap()
        .messages
        .is_empty());
    assert!(!temporary.path().join("launches.txt").exists());

    let lease = state.provider_support.pin_chatgpt_funding().unwrap();
    assert!(state.provider_support.changing_funding("openai").is_err());
    assert!(state
        .provider_support
        .changing_funding("xai")
        .unwrap()
        .is_none());
    drop(lease);
    assert!(state
        .provider_support
        .changing_funding("openai")
        .unwrap()
        .is_some());
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn a_removed_subscription_model_never_retries_with_an_api_key() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "plan-gone");
    let mut state = AppState::for_test(temporary.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/model_gone_pi.py"),
    );
    install_model_gone_catalog(&state);
    let auth = state.pi_agent_data_dir().unwrap().join("auth.json");
    fs::write(&auth, r#"{"openai":{"type":"oauth","access":"fixture","refresh":"fixture","expires":4102444800000}}"#).unwrap();
    fs::write(temporary.path().join("replace-plan-with-fixture-key"), []).unwrap();
    let owner = profile("loupist-plan-gone", &workspace, 1);
    seed_profile(state.store.as_ref(), &owner);
    let thread = chat("chat-plan-gone", &owner.id, 1);
    state.store.create_chat(&thread).unwrap();
    let request = ChatSendRequest {
        model_profile_id: "openai/gone-model".into(),
        thinking_level: "high".into(),
        ..send_request(
            "plan-gone",
            &owner.id,
            &thread.id,
            "Synthetic plan request.",
        )
    };
    send_chat(request, ChatEventSink::new(|_| Ok(())), &state, None)
        .await
        .unwrap();
    drain(&state).await;
    assert_eq!(
        fs::read_to_string(temporary.path().join("launches.txt")).unwrap(),
        "gone-model\n"
    );
    let stored = state.store.get_chat(&thread.id).unwrap().unwrap();
    assert_eq!(stored.messages.len(), 2);
    assert_eq!(
        stored.messages[1].failure_kind,
        Some(crate::domain::ChatFailureKind::ModelGone)
    );
    assert!(state
        .model_catalog()
        .unwrap()
        .resolve("openai/gone-model")
        .is_err());
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn chat_followup_after_first_stop_gets_a_title_and_preserves_a_rename() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};
    use futures_util::FutureExt;

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "stopped-title");
    let mut state = AppState::for_test(temporary.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/native_activity_pi.py"),
    );
    let profile = profile("loupist-stopped-title", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let mut chat = chat("chat-stopped-title", &profile.id, 1);
    chat.title = "".into();
    state.store.create_chat(&chat).unwrap();

    let stopped = "Check the segment notes in the annual report before the call";
    let titled = crate::commands::fallback_chat_title(stopped);
    for (run_id, prompt, stop, expected_title, provisional) in [
        // The stopped first reply titles the session from its request, with no model call.
        ("first-stop", stopped, true, titled.as_str(), true),
        // Another unfinished reply keeps that title.
        (
            "second-stop",
            "Read notes.txt.",
            true,
            titled.as_str(),
            true,
        ),
        // The first finished reply titles it as it would an untitled session.
        (
            "followup",
            "Read notes.txt.",
            false,
            "Read notes.txt.",
            false,
        ),
        (
            "after-rename",
            "Read notes.txt.",
            false,
            "My research",
            false,
        ),
    ] {
        if run_id == "after-rename" {
            let before = state.store.get_chat(&chat.id).unwrap().unwrap();
            let mut renamed = before.clone();
            renamed.title = "My research".into();
            state.store.replace_chat(&before, &renamed).unwrap();
        }
        let stop_state = state.clone();
        let titles = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = titles.clone();
        let sink = ChatEventSink::new(move |event| {
            if let ChatStreamEvent::Title { title, .. } = &event {
                seen.lock().unwrap().push(title.clone());
            }
            if stop && matches!(event, ChatStreamEvent::Started { .. }) {
                stop_state
                    .cancel_run(run_id, RunKind::Chat)
                    .now_or_never()
                    .unwrap()
                    .unwrap();
            }
            Ok(())
        });
        send_chat(
            send_request(run_id, &profile.id, &chat.id, prompt),
            sink,
            &state,
            None,
        )
        .await
        .unwrap();
        drain(&state).await;
        let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
        assert_eq!(stored.title, expected_title, "{run_id}");
        assert_eq!(stored.title_provisional, provisional, "{run_id}");
        // The renderer learns a title only when this reply gave one.
        let given = matches!(run_id, "first-stop" | "followup");
        assert_eq!(
            *titles.lock().unwrap(),
            if given {
                vec![expected_title.to_owned()]
            } else {
                vec![]
            },
            "{run_id}"
        );
        let expected_status = if stop {
            ChatMessageStatus::Aborted
        } else {
            ChatMessageStatus::Complete
        };
        assert_eq!(stored.messages.last().unwrap().status, expected_status);
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn native_tool_activity_and_redacted_trace_survive_completed_chat_reload() {
    use crate::{
        chat::progress::{ChatProgressItem, ChatProgressStatus},
        commands::workspace::{chat_activity_read, ChatActivityRequest},
        domain::ToolTraceOutcome,
        store::SqliteStore,
    };

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "native-activity");
    fs::write(temporary.path().join("trace-broker-calls"), "").unwrap();
    fs::write(workspace.join("notes.txt"), "Retained local evidence.\n").unwrap();
    let app_data = temporary.path().join("app");
    let mut state = AppState::for_persistent_test(app_data.clone());
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/native_activity_pi.py"),
    );
    let profile = profile("loupist-native-activity", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let chat = chat("chat-native-activity", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();
    let state_for_reload = state.clone();
    let app = mock_app(state);
    let (events_tx, mut events_rx) = tokio::sync::mpsc::unbounded_channel();
    let channel = Channel::new(move |body| {
        let event: serde_json::Value = body.deserialize().unwrap();
        events_tx.send(event).unwrap();
        Ok(())
    });
    chat_send(
        send_request("chat-activity", &profile.id, &chat.id, "Read notes.txt.").into(),
        channel,
        app.state(),
    )
    .await
    .unwrap();
    let events = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        let mut events = Vec::new();
        while let Some(event) = events_rx.recv().await {
            events.push(event);
        }
        events
    })
    .await
    .expect("scripted Chat turn did not release its event channel");
    assert!(
        events.iter().any(|event| event["type"] == "completed"),
        "Chat did not complete: {events:?}"
    );
    let live_detail_id = events
        .iter()
        .filter_map(|event| event.pointer("/patch/upsertItems")?.as_array())
        .flatten()
        .find_map(|item| item.get("detailId")?.as_str())
        .expect("native tool progress omitted its activity reference")
        .to_owned();
    drop(app);

    // Reload canonical history through a fresh database connection. The mock
    // Tauri manager retains its app lock, so keep the same idle runtime scope.
    let mut reloaded_state = state_for_reload;
    reloaded_state.store = Arc::new(SqliteStore::open(app_data.join("loupist.sqlite3")).unwrap());
    let reloaded = reloaded_state.store.get_chat(&chat.id).unwrap().unwrap();
    let assistant = reloaded.messages.last().unwrap();
    assert_eq!(assistant.status, ChatMessageStatus::Complete);
    let trace = assistant.tool_trace.as_ref().unwrap();
    let entry = |call_id: &str| {
        trace
            .entries
            .iter()
            .find(|entry| entry.call_id.as_deref() == Some(call_id))
            .unwrap()
    };
    assert_eq!(entry("history-ok").outcome, ToolTraceOutcome::Ok);
    assert_eq!(entry("history-bad").outcome, ToolTraceOutcome::Error);
    assert_eq!(
        entry("history-bad").args.as_ref().unwrap()["password"],
        "[REDACTED]"
    );
    assert!(!serde_json::to_string(trace)
        .unwrap()
        .contains("fictional-sensitive-value"));
    let tool_items = assistant
        .progress
        .as_ref()
        .unwrap()
        .items
        .iter()
        .filter_map(|item| match item {
            ChatProgressItem::Tool {
                detail_id,
                file_path,
                status,
                ..
            } => Some((detail_id.clone(), file_path.clone(), *status)),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        tool_items,
        [(
            Some(live_detail_id.clone()),
            Some("notes.txt".to_owned()),
            ChatProgressStatus::Succeeded
        )]
    );
    let reloaded_app = mock_app(reloaded_state);
    let detail = chat_activity_read(
        ChatActivityRequest {
            loupist_id: profile.id,
            thread_id: chat.id,
            detail_id: live_detail_id.clone(),
        },
        reloaded_app.state(),
    )
    .await
    .unwrap();
    assert_eq!(detail.id, live_detail_id);
    assert_eq!(detail.status, ChatProgressStatus::Succeeded);
    assert_eq!(detail.output, "Retained local evidence.\n");
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn chat_startup_stop_drains_without_relaunch_or_prompt() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};
    use std::time::Duration;
    use tokio::{net::UnixDatagram, time::timeout};

    for warm in [false, true] {
        let temporary = tempfile::Builder::new()
            .prefix("chat-startup-stop-")
            .tempdir_in("/tmp")
            .unwrap();
        let workspace = temporary.path().join("workspace");
        initialized_workspace(&workspace, "startup-stop");
        let mut state = AppState::for_test(temporary.path().join("app"));
        install_chat_rpc_fixture(
            &mut state,
            temporary.path(),
            include_str!("fixtures/native_activity_pi.py"),
        );
        let profile = profile("loupist-startup-stop", &workspace, 1);
        seed_profile(state.store.as_ref(), &profile);
        let chat = chat("chat-startup-stop", &profile.id, 1);
        state.store.create_chat(&chat).unwrap();
        let trace_file = temporary.path().join("startup-trace.jsonl");
        fs::write(&trace_file, "").unwrap();
        let request = |run_id: &str| send_request(run_id, &profile.id, &chat.id, "Read notes.txt.");

        if warm {
            send_chat(
                request("warm"),
                ChatEventSink::new(|_| Ok(())),
                &state,
                None,
            )
            .await
            .unwrap();
            timeout(Duration::from_secs(30), state.run_coordinator.drain())
                .await
                .expect("warm-up Chat did not drain")
                .unwrap();
            let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
            assert!(
                stored.pi_session_cache.is_some(),
                "initial turn did not seal a warm cache"
            );
        }

        // The fixture holds startup and signals when it reads the first control.
        let startup_ready = UnixDatagram::bind(temporary.path().join("hold-pi-startup")).unwrap();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured_events = events.clone();
        let sink = ChatEventSink::new(move |event| {
            captured_events.lock().unwrap().push(event);
            Ok(())
        });
        let run_id = "stop";
        let started = send_chat(request(run_id), sink, &state, None);
        tokio::pin!(started);
        let mut ready = [0];
        tokio::select! {
            result = &mut started => panic!("Chat returned before Pi held startup: {result:?}"),
            received = timeout(Duration::from_secs(45), startup_ready.recv(&mut ready)) => {
                assert_eq!(received.expect("Pi did not signal held startup").unwrap(), 1);
            }
        }
        state.cancel_run(run_id, RunKind::Chat).await.unwrap();
        let started = timeout(Duration::from_secs(15), started)
            .await
            .expect("Stop did not drain Chat during Pi startup")
            .unwrap();
        assert_eq!(started.run_id, run_id);

        let trace = fs::read_to_string(&trace_file)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .collect::<Vec<_>>();
        let count = |trace: &[serde_json::Value], name: &str| {
            trace.iter().filter(|event| event["event"] == name).count()
        };
        assert_eq!(
            count(&trace, "launch"),
            1 + usize::from(warm),
            "Stop must never trigger a cold fallback"
        );
        assert_eq!(
            count(&trace, "prompt"),
            usize::from(warm),
            "the cancelled startup must never send a model prompt"
        );
        assert_eq!(count(&trace, "abort"), 1);
        for event in trace.iter().filter(|event| event["event"] == "launch") {
            let pid = event["pid"].as_i64().unwrap() as i32;
            assert_eq!(
                unsafe { libc::kill(pid, 0) },
                -1,
                "fixture child {pid} survived Stop"
            );
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ESRCH)
            );
        }
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, ChatStreamEvent::Aborted { .. })));
        assert_eq!(state.run_coordinator.active_count(), 0);
        for directory in [
            &state.artifacts.broker_dir,
            &state.artifacts.process_lease_dir,
        ] {
            assert!(
                fs::read_dir(directory).unwrap().next().is_none(),
                "lease remained in {directory:?}"
            );
        }
        let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
        assert_eq!(
            stored.messages.last().unwrap().status,
            ChatMessageStatus::Aborted
        );
        assert!(stored.pi_session_cache.is_none());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn chat_launch_failure_persists_a_sanitized_terminal_error() {
    use crate::commands::chat_runtime::FAILED_CHAT_CONTENT;
    use std::sync::Mutex;

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "chat-launch-failure");
    let mut state = AppState::for_test(temporary.path().join("app"));
    Arc::make_mut(&mut state.artifacts).pi = Some(pi_artifacts(
        temporary.path().join("missing-pi"),
        temporary.path().join("unused-pi-runtime"),
    ));
    let profile = profile("loupist-chat-launch-failure", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    // Exercise the real default Memory path inside a Tokio runtime.
    crate::commands::knowledge::file_test_perspective(
        &state,
        &profile.id,
        "Distinguish reported facts from assumptions.",
    );
    let mut chat = chat("chat-launch-failure", &profile.id, 1);
    chat.title.clear();
    state.store.create_chat(&chat).unwrap();

    let app = mock_app(state);
    let events = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let captured_events = events.clone();
    let channel = Channel::new(move |body| {
        captured_events
            .lock()
            .unwrap()
            .push(body.deserialize().unwrap());
        Ok(())
    });
    let request = ChatSendRequest {
        use_memory: true,
        as_of: Some("2026-03-03".into()),
        ..send_request(
            "chat-launch-failure",
            &profile.id,
            &chat.id,
            "Persist this request before Pi launch fails.",
        )
    };
    chat_send(request.into(), channel, app.state())
        .await
        .unwrap();

    let state = app.state::<AppState>();
    assert_eq!(state.run_coordinator.active_count(), 0);
    let events = events.lock().unwrap();
    let terminal = events.last().unwrap();
    assert_eq!(terminal["type"], "error");
    assert_eq!(terminal["message"], FAILED_CHAT_CONTENT);
    // The renderer hides the placeholder by this flag, never by its text.
    assert_eq!(terminal["placeholder"], true);
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    // A failed first reply titles the untitled session from its request.
    let title =
        crate::commands::fallback_chat_title("Persist this request before Pi launch fails.");
    assert_eq!(
        (stored.title.as_str(), stored.title_provisional),
        (title.as_str(), true)
    );
    assert!(events
        .iter()
        .any(|event| event["type"] == "title" && event["title"] == title.as_str()));
    assert_eq!(stored.messages.len(), 2);
    let error = &stored.messages[1];
    assert_eq!(error.status, ChatMessageStatus::Error);
    assert_eq!(error.content, FAILED_CHAT_CONTENT);
    // Stored replies keep only the text; the thread view marks it again.
    let thread = crate::commands::types::chat_dto(&stored).unwrap();
    assert!(thread.messages[1].placeholder && !thread.messages[0].placeholder);
    // The missing executable fails runtime-integrity validation before spawn.
    assert_eq!(
        error.failure_kind,
        Some(crate::domain::ChatFailureKind::ProtocolError)
    );
    assert!(error.memory_update.is_none());
    // A failed turn stores no number checks or as-of report; its request keeps the date for Retry.
    assert!(error.number_checks.is_empty() && error.as_of_report.is_none());
    assert_eq!(stored.messages[0].as_of.as_deref(), Some("2026-03-03"));
    assert!(!temporary.path().join("missing-pi").exists());
}

#[test]
fn cold_bootstrap_restores_history_saved_work_and_attachments() {
    use crate::{
        chat::artifacts::{ChatArtifactKind, ChatArtifactRef},
        chat::progress::{
            ChatProgress, ChatProgressCategory, ChatProgressItem, ChatProgressOperation,
            ChatProgressStatus,
        },
        domain::{ChatEvidenceKind, ChatEvidenceRef},
    };

    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let note = b"Revenue quality improved after low-margin churn.";
    let directory = root.join("chat-a/question");
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("attachment-a"), note).unwrap();
    fs::write(directory.join("attachment-invalid"), [0xff, 0xfe]).unwrap();
    let digest = "ab".repeat(32);
    let evidence = |index: u32, excerpt: &str| ChatEvidenceRef {
        id: format!("ev_{index:032x}"),
        title: "Samsung 2025 filing".into(),
        kind: ChatEvidenceKind::Original,
        url: None,
        provider: None,
        tool_name: "web_fetch".into(),
        user_provided: false,
        calc_operation: None,
        read_ref: None,
        retrieved_at: "2026-10-11T00:00:00Z".into(),
        published_at: None,
        as_of: None,
        coverage: None,
        excerpt: excerpt.into(),
        excerpt_match: None,
        excerpt_truncated: false,
        content_sha256: digest.clone(),
        warnings: vec![],
        dataset_ref: None,
        model_delivery: None,
        upstream_evidence_ids: vec![],
    };
    let history = vec![
        ChatMessage {
            attachments: vec![
                stored_attachment("attachment-a", "cohort-notes.txt", "text/plain", note),
                stored_attachment(
                    "attachment-invalid",
                    "legacy.txt",
                    "text/plain",
                    &[0xff, 0xfe],
                ),
            ],
            ..chat_message("question", ChatRole::User, "First question")
        },
        ChatMessage {
            created_at_ms: 2,
            artifact_refs: vec![ChatArtifactRef {
                artifact_id: "artifact-chart".into(),
                revision: 1,
                kind: ChatArtifactKind::Chart,
                title: "Quarterly chart".into(),
                digest: digest.clone(),
            }],
            evidence_refs: vec![evidence(1, "Revenue rose."), evidence(2, "Same filing.")],
            progress: Some(ChatProgress {
                active_plan_path: None,
                save_activity: None,
                started_at_ms: 1,
                finished_at_ms: Some(2),
                items: vec![ChatProgressItem::Tool {
                    id: "tool-1".into(),
                    tool_name: Some("write".into()),
                    origin: None,
                    parent_step: None,
                    category: ChatProgressCategory::Files,
                    operation: ChatProgressOperation::Write,
                    action: "Saved a file".into(),
                    running: None,
                    target: Some("notes/filing.md".into()),
                    href: None,
                    source: None,
                    summary: None,
                    result_ids: Vec::new(),
                    written_paths: Vec::new(),
                    created_paths: Vec::new(),
                    entity_ids: Vec::new(),
                    output_revision: None,
                    detail_id: None,
                    file_path: Some("notes/filing.md".into()),
                    status: ChatProgressStatus::Succeeded,
                    failure_reason: None,
                    refusal: None,
                    started_at_ms: 1,
                    finished_at_ms: Some(2),
                }],
                plan: None,
                approvals: Vec::new(),
                questions: Vec::new(),
            }),
            ..chat_message("answer", ChatRole::Assistant, "First answer")
        },
    ];
    let cold = |current: &str| {
        pi_chat_turn_prompt(
            current,
            TURN_ENVELOPE,
            false,
            Some(ColdChatBootstrap {
                defer_bot_replies: false,
                attachments_root: root,
                thread_id: "chat-a",
                history: &history,
                current_image_bytes: 0,
                current_image_count: 0,
                historical_images: &mut Vec::new(),
            }),
        )
        .unwrap()
    };
    let prompt = cold("Follow-up question");
    for expected in [
        "First question",
        "First answer",
        "Follow-up question",
        "cohort-notes.txt",
        "Revenue quality improved after low-margin churn.",
        // Invalid historical text degrades to its metadata.
        "legacy.txt",
        "Quarterly chart",
        "notes/filing.md",
    ] {
        assert!(prompt.contains(expected), "cold prompt omitted {expected}");
    }
    assert_eq!(prompt.matches("Samsung 2025 filing").count(), 1);
    assert!(!prompt.contains("Revenue rose."));

    fs::write(
        directory.join("attachment-a.md"),
        "Extracted prefix from the original note.",
    )
    .unwrap();
    assert!(cold("Again").contains("Extracted prefix from the original note."));

    let warm = pi_chat_turn_prompt("Warm follow-up", TURN_ENVELOPE, false, None).unwrap();
    assert!(warm.contains("Warm follow-up"));
    assert!(!warm.contains("First answer"));
}

#[test]
fn native_chat_prompt_expands_current_skills_and_preserves_memory_authority() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };

    let temporary = tempfile::tempdir().unwrap();
    let history = vec![chat_message(
        "earlier-request",
        ChatRole::User,
        "/skill:manual-study Compare the 2025 fiscal periods in KRW.",
    )];
    let cases = [
        (
            "/skill:manual-study compare these rows",
            false,
            false,
            false,
        ),
        (
            "/skill:manual-study continue with these rows",
            true,
            true,
            false,
        ),
        (
            "Continue that comparison; use USD instead of KRW.",
            true,
            true,
            true,
        ),
        (
            "Explain the text /skill:manual-study without running it.",
            true,
            false,
            false,
        ),
    ];
    let input = cases
        .iter()
        .map(|(current, cold, read_memory, save_memory)| {
            let mut images = Vec::new();
            let prompt = pi_chat_turn_prompt(
                current,
                TURN_ENVELOPE,
                false,
                cold.then_some(ColdChatBootstrap {
                    defer_bot_replies: false,
                    attachments_root: temporary.path(),
                    thread_id: "chat-native-prompt",
                    history: &history,
                    current_image_bytes: 0,
                    current_image_count: 0,
                    historical_images: &mut images,
                }),
            )
            .unwrap();
            let profile =
                agent_harness::AgentRuntimeProfile::new("chat", *read_memory, *save_memory, &[])
                    .unwrap();
            serde_json::json!({ "prompt": prompt, "runtime_profile": profile })
        })
        .collect::<Vec<_>>();

    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/commands/tests/fixtures/native_prompt_probe.mjs");
    let mut command = Command::new("node");
    command
        .arg(fixture)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("HOME", temporary.path())
        .env("USERPROFILE", temporary.path())
        .env("TMPDIR", temporary.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    if let Some(system_root) = std::env::var_os("SYSTEMROOT") {
        command.env("SYSTEMROOT", system_root);
    }
    let mut child = command
        .spawn()
        .expect("the app's Node runtime is required for native Pi tests");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&input).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "native prompt probe: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let observed: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(observed.len(), cases.len());
    for (index, (current, cold, read_memory, save_memory)) in cases.iter().enumerate() {
        let result = &observed[index];
        let user_text = result["user_text"].as_str().unwrap();
        assert!(user_text.contains(current));
        assert_eq!(user_text.contains("MANUAL_STUDY_BODY"), index < 2);
        assert_eq!(result["manual_skill_advertised"], false);
        assert_eq!(result["runtime"]["memory_access_enabled"], *read_memory);
        assert_eq!(result["runtime"]["memory_update_enabled"], *save_memory);
        assert_eq!(result["source_component_loadable"], *save_memory);
        let tools = result["registered_tools"].as_array().unwrap();
        assert!(tools.iter().any(|name| name == "chat_history"));
        for writer in ["source_save", "note_save", "principle_save"] {
            assert_eq!(tools.iter().any(|name| name == writer), *save_memory);
        }
        assert_eq!(user_text.contains(&history[0].content), *cold);
    }
}

#[test]
fn cold_chat_historical_images_respect_the_four_image_turn_budget() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let directory = root.join("chat-a/message-images");
    fs::create_dir_all(&directory).unwrap();
    let attachments = (0..2_u8)
        .map(|index| {
            let id = format!("image-{index}");
            let bytes = vec![index + 1; 8];
            fs::write(directory.join(&id), &bytes).unwrap();
            stored_attachment(&id, &format!("chart-{index}.png"), "image/png", &bytes)
        })
        .collect();
    let history = vec![ChatMessage {
        attachments,
        ..chat_message("message-images", ChatRole::User, "Compare these charts")
    }];

    for (current_count, expected_historical) in [(0, 2), (2, 2), (3, 1), (4, 0)] {
        let mut historical = Vec::new();
        bootstrap_pi_chat_session_from_sqlite(
            root,
            "chat-a",
            &history,
            "Continue",
            TURN_ENVELOPE,
            0,
            current_count,
            &mut historical,
        )
        .unwrap();
        assert_eq!(historical.len(), expected_historical);
    }
}

#[test]
fn cold_chat_keeps_history_when_old_attachments_are_missing_or_changed() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let directory = root.join("chat-a/question");
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("changed"), b"changed").unwrap();
    fs::write(directory.join("good"), b"intact").unwrap();
    fs::write(directory.join("extracted.md"), b"Extracted document").unwrap();
    let history = vec![ChatMessage {
        attachments: vec![
            stored_attachment("missing", "missing.txt", "text/plain", b"missing"),
            stored_attachment("changed", "changed.txt", "text/plain", b"initial"),
            stored_attachment("good", "good.txt", "text/plain", b"intact"),
            stored_attachment("extracted", "report.pdf", "application/pdf", b"raw"),
        ],
        ..chat_message("question", ChatRole::User, "Earlier question")
    }];
    let prompt = bootstrap_pi_chat_session_from_sqlite(
        root,
        "chat-a",
        &history,
        "Continue",
        TURN_ENVELOPE,
        0,
        0,
        &mut Vec::new(),
    )
    .unwrap();
    let entry = prompt
        .split("<conversation_history_jsonl>\n")
        .nth(1)
        .unwrap()
        .lines()
        .next()
        .unwrap();
    let entry: serde_json::Value = serde_json::from_str(entry).unwrap();
    assert_eq!(entry["content"], "Earlier question");
    let attachments = entry["attachments"].as_array().unwrap();
    for item in &attachments[..2] {
        assert!(item["restored_content"].is_null());
        assert_eq!(item["restoration"], "metadata_and_digest_only");
    }
    assert_eq!(attachments[2]["restored_content"]["content"], "intact");
    assert_eq!(
        attachments[2]["restoration"],
        "digest_verified_bounded_content"
    );
    assert_eq!(attachments[3]["restoration"], "bounded_extracted_content");
}

#[test]
fn cold_chat_restoration_keeps_text_and_image_budgets_separate() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let directory = root.join("chat-a/question");
    fs::create_dir_all(&directory).unwrap();
    let text = vec![b'a'; 800 * 1024];
    fs::write(directory.join("text"), &text).unwrap();
    let image = vec![1; 1600 * 1024];
    fs::write(directory.join("image"), &image).unwrap();
    let history = vec![ChatMessage {
        attachments: vec![
            stored_attachment("text", "large.txt", "text/plain", &text),
            stored_attachment("image", "first.png", "image/png", &image),
            stored_attachment("image", "second.png", "image/png", &image),
        ],
        ..chat_message("question", ChatRole::User, "Earlier question")
    }];
    for (current_image_bytes, expected_images) in [
        (0, 2),
        (5 * 1024 * 1024 - image.len(), 1),
        (5 * 1024 * 1024 - image.len() + 1, 0),
    ] {
        let mut images = Vec::new();
        let prompt = bootstrap_pi_chat_session_from_sqlite(
            root,
            "chat-a",
            &history,
            "Continue",
            TURN_ENVELOPE,
            current_image_bytes,
            1,
            &mut images,
        )
        .unwrap();
        assert_eq!(images.len(), expected_images);
        assert!(prompt.contains(&"a".repeat(16 * 1024)));
        assert!(!prompt.contains(&"a".repeat(16 * 1024 + 1)));
    }
}

#[test]
fn answer_feedback_persists_clears_and_enforces_message_authority() {
    use crate::commands::{records::set_feedback, types::ChatFeedbackRequest};
    use crate::domain::ChatFeedbackRating;

    let directory = tempfile::tempdir().unwrap();
    let state = AppState::for_test(directory.path().join("app"));
    let loupist = profile("loupist-feedback", &directory.path().join("workspace"), 1);
    seed_profile(state.store.as_ref(), &loupist);
    let other_loupist = profile(
        "other-loupist",
        &directory.path().join("other-workspace"),
        1,
    );
    seed_profile(state.store.as_ref(), &other_loupist);
    let mut thread = chat("chat-feedback", &loupist.id, 1);
    thread.messages = vec![
        chat_message("user-feedback", ChatRole::User, "Question"),
        chat_message("answer-feedback", ChatRole::Assistant, "Answer"),
        ChatMessage {
            status: ChatMessageStatus::Error,
            ..chat_message("failed-feedback", ChatRole::Assistant, "Failed")
        },
        ChatMessage {
            status: ChatMessageStatus::Aborted,
            ..chat_message("stopped-feedback", ChatRole::Assistant, "Stopped")
        },
    ];
    state.store.create_chat(&thread).unwrap();
    let request = || ChatFeedbackRequest {
        loupist_id: loupist.id.clone(),
        thread_id: thread.id.clone(),
        message_id: "answer-feedback".into(),
        rating: Some(ChatFeedbackRating::Down),
        correction: Some("  Use consolidated profit.  ".into()),
    };
    let saved = set_feedback(&state, request()).unwrap();
    assert_eq!(
        saved.correction.as_deref(),
        Some("Use consolidated profit.")
    );
    let feedback = || {
        state.store.get_chat(&thread.id).unwrap().unwrap().messages[1]
            .feedback
            .clone()
    };
    assert_eq!(feedback(), Some(saved.clone()));

    let mut refused = vec![
        ChatFeedbackRequest {
            loupist_id: other_loupist.id.clone(),
            ..request()
        },
        ChatFeedbackRequest {
            correction: Some("가".repeat(4001)),
            ..request()
        },
    ];
    for id in [
        "user-feedback",
        "failed-feedback",
        "stopped-feedback",
        "missing",
    ] {
        refused.push(ChatFeedbackRequest {
            message_id: id.into(),
            ..request()
        });
    }
    for invalid in refused {
        assert!(set_feedback(&state, invalid).is_err());
    }
    assert_eq!(feedback(), Some(saved));

    let cleared = set_feedback(
        &state,
        ChatFeedbackRequest {
            rating: None,
            correction: Some("  ".into()),
            ..request()
        },
    )
    .unwrap();
    assert!(cleared.rating.is_none() && cleared.correction.is_none());
    assert_eq!(feedback(), Some(cleared));
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn finished_answers_store_number_checks_and_the_as_of_date() {
    use crate::commands::chat_runtime::{send_chat, ChatEventSink};
    use crate::domain::{NumberCheckKind, NumberCheckStatus};

    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    initialized_workspace(&workspace, "answer-checks");
    let mut state = AppState::for_test(temporary.path().join("app"));
    install_chat_rpc_fixture(
        &mut state,
        temporary.path(),
        include_str!("fixtures/answer_checks_pi.py"),
    );
    let profile = profile("loupist-answer-checks", &workspace, 1);
    seed_profile(state.store.as_ref(), &profile);
    let chat = chat("chat-answer-checks", &profile.id, 1);
    state.store.create_chat(&chat).unwrap();

    // A date after today or before 1990 is refused before anything is stored.
    for date in ["2999-01-01", "1989-12-31", "2026-3-3"] {
        let request = ChatSendRequest {
            as_of: Some(date.into()),
            ..send_request("answer-checks-bad", &profile.id, &chat.id, "Margin?")
        };
        assert!(
            send_chat(request, ChatEventSink::new(|_| Ok(())), &state, None)
                .await
                .is_err(),
            "{date}"
        );
    }
    assert!(state
        .store
        .get_chat(&chat.id)
        .unwrap()
        .unwrap()
        .messages
        .is_empty());

    let request = ChatSendRequest {
        as_of: Some("2026-03-03".into()),
        ..send_request(
            "answer-checks-1",
            &profile.id,
            &chat.id,
            "What was the margin?",
        )
    };
    send_chat(request, ChatEventSink::new(|_| Ok(())), &state, None)
        .await
        .unwrap();
    drain(&state).await;
    let stored = state.store.get_chat(&chat.id).unwrap().unwrap();
    let (user, answer) = (&stored.messages[0], stored.messages.last().unwrap());
    assert_eq!(answer.status, ChatMessageStatus::Complete);
    assert_eq!(user.as_of.as_deref(), Some("2026-03-03"));
    assert_eq!(answer.as_of.as_deref(), Some("2026-03-03"));
    assert_eq!(
        answer
            .as_of_report
            .as_ref()
            .map(|report| report.cutoff.as_str()),
        Some("2026-03-03")
    );
    // The as-of envelope reached the model beside the live time.
    let prompt = fs::read_to_string(temporary.path().join("prompt.txt")).unwrap();
    assert!(prompt.contains("loupist-as-of/1"), "{prompt}");
    assert!(prompt.contains(r#""cutoff":"2026-03-03""#), "{prompt}");
    let url = format!("#evidence-{}", answer.evidence_refs[0].id);
    assert!(answer.content.contains(&format!("[8.42%]({url})")));
    assert!(answer.content.contains(&format!("[9.1%]({url})")));
    assert!(answer
        .content
        .contains(&format!("`[8.42%](citation_url={url})`")));
    assert!(answer
        .content
        .contains(&format!("```md\n[9.1%](citation_url:{url})\n```")));

    // Every number link was checked against the calculation; "the calculation" is not a number.
    // A link one character off this reply's id is stored rebound; one naming no read is unlinked.
    let checks: Vec<_> = answer
        .number_checks
        .iter()
        .map(|check| (check.text.as_str(), check.kind, check.status))
        .collect();
    assert_eq!(
        checks,
        [
            (
                "8.42%",
                NumberCheckKind::Calculated,
                NumberCheckStatus::Matched
            ),
            (
                "9.1%",
                NumberCheckKind::Calculated,
                NumberCheckStatus::Differs
            ),
            (
                "8.42%",
                NumberCheckKind::Calculated,
                NumberCheckStatus::Matched
            ),
            (
                "7.7%",
                NumberCheckKind::Passage,
                NumberCheckStatus::Unlinked
            ),
        ]
    );
    let repaired = &answer.number_checks[2];
    assert_eq!(repaired.evidence_id, answer.evidence_refs[0].id);
    let written = repaired.repaired_from.as_deref().unwrap();
    assert_ne!(written, repaired.evidence_id);
    assert!(answer
        .content
        .contains(&format!("It held at [8.42%]({url}) after the [7.7%](#evidence-ev_0123456789abcdef0123456789abcdef) low.")));
    assert!(!answer.content.contains(written));
    assert_eq!(answer.number_checks[1].nearest.as_deref(), Some("8.42%"));
    let calc = answer.number_checks[0].calc.as_ref().unwrap();
    assert_eq!(
        calc.formulas,
        ["Operating income / Revenue = 38.1 / 452.3 = 8.42%"]
    );
    assert!(calc.inputs.iter().all(|input| input.evidence_id.is_none()));
    // The renderer reads the same checks.
    let dto = crate::commands::chat_dto(&stored).unwrap();
    let wire = serde_json::to_value(dto.messages.last().unwrap()).unwrap();
    assert_eq!(wire["number_checks"][1]["status"], "differs");
    assert_eq!(wire["number_checks"][2]["repairedFrom"], written);
    assert_eq!(wire["number_checks"][3]["status"], "unlinked");
    assert_eq!(wire["as_of"], "2026-03-03");
    assert_eq!(wire["as_of_report"]["cutoff"], "2026-03-03");

    // The next reply's envelope names the number its previous reply could not link.
    send_chat(
        send_request("answer-checks-2", &profile.id, &chat.id, "And now?"),
        ChatEventSink::new(|_| Ok(())),
        &state,
        None,
    )
    .await
    .unwrap();
    drain(&state).await;
    let prompt = fs::read_to_string(temporary.path().join("prompt.txt")).unwrap();
    assert!(
        prompt.contains("previous_reply_unlinked_figures"),
        "{prompt}"
    );
    assert!(prompt.contains(r#""number":"7.7%""#), "{prompt}");
    assert!(
        prompt.contains(r##""link":"#evidence-ev_0123456789abcdef0123456789abcdef""##),
        "{prompt}"
    );
    assert!(!prompt.contains(written), "{prompt}");
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
pub(in crate::commands) fn install_google_fixture(state: &AppState) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let fixtures = state.artifacts.app_data_dir.join("fixtures");
    fs::create_dir(&fixtures).unwrap();
    let agent = fixtures.join("antigravity-acp");
    fs::write(&agent, include_str!("fixtures/google_switch.py")).unwrap();
    fs::set_permissions(&agent, fs::Permissions::from_mode(0o700)).unwrap();
    fixtures
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
pub(in crate::commands) async fn link_google_fixture(
    state: &AppState,
) -> Result<crate::providers::catalog::ModelCatalogView, CommandError> {
    let attempt = uuid::Uuid::new_v4().to_string();
    let attempt_for_code = attempt.clone();
    let support = state.provider_support.clone();
    let channel = tauri::ipc::Channel::new(move |event| {
        let message = event.deserialize::<serde_json::Value>()?;
        if message["type"] == "manual_entry" {
            support
                .submit_oauth_code("synthetic-approval", Some(&attempt_for_code))
                .unwrap();
        }
        Ok(())
    });
    crate::commands::provider_runtimes::google::connect(state, &channel, Some(&attempt)).await
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn google_chat_runtime_restores_model_specific_thinking_and_checks_it_before_prompt() {
    use crate::commands::{
        chat_runtime::{send_chat, ChatEventSink},
        provider_runtimes::google,
    };
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    initialized_workspace(&workspace, "thinking");
    let app = temp.path().join("app");
    let state = AppState::for_persistent_test(app.clone());
    let fixtures = install_google_fixture(&state);
    fs::write(fixtures.join("thinking-config"), []).unwrap();
    let view = link_google_fixture(&state).await.unwrap();
    let gemini = view
        .models
        .iter()
        .find(|model| model.model == "fixture-gemini")
        .unwrap();
    let fixed = view
        .models
        .iter()
        .find(|model| model.model == "fixture-fixed")
        .unwrap();
    assert_eq!(gemini.provider, google::PROVIDER);
    assert!(gemini.reasoning);
    assert_eq!(gemini.thinking_levels, ["low", "xhigh"]);
    assert_eq!(gemini.thinking_level_map["xhigh"].as_deref(), Some("extra"));
    assert!(!fixed.reasoning);
    assert_eq!(fixed.thinking_levels, ["off"]);
    assert!(fixed.thinking_level_map.is_empty());
    let owner = profile("loupist-thinking", &workspace, 1);
    seed_profile(state.store.as_ref(), &owner);
    let thread = chat("chat-thinking", &owner.id, 1);
    state.store.create_chat(&thread).unwrap();
    state.close_after_turns_for_restart_test().await;
    let reopened = AppState::for_persistent_test(app);
    let restored = reopened.model_catalog_view().unwrap();
    let restored = restored
        .models
        .iter()
        .find(|model| model.id == gemini.id)
        .unwrap();
    assert_eq!(restored.thinking_level_map, gemini.thinking_level_map);
    let request = |id: &str, model: &str, level: &str| ChatSendRequest {
        model_profile_id: model.into(),
        thinking_level: level.into(),
        ..send_request(id, &owner.id, &thread.id, "synthetic thinking question")
    };
    let send = |id, model, level| {
        send_chat(
            request(id, model, level),
            ChatEventSink::new(|_| Ok(())),
            &reopened,
            None,
        )
    };
    for (id, model, level) in [
        ("thinking-unknown", gemini.id.as_str(), "future"),
        ("thinking-not-offered", gemini.id.as_str(), "high"),
        ("thinking-fixed-invalid", fixed.id.as_str(), "high"),
    ] {
        let error = send(id, model, level).await.unwrap_err();
        assert_eq!(error.code, "invalid_request");
    }
    let retired = fixtures.join("thinking-retired");
    fs::write(&retired, []).unwrap();
    let error = send("thinking-stale", &gemini.id, "xhigh")
        .await
        .unwrap_err();
    assert_eq!(error.code, "invalid_request");
    fs::remove_file(retired).unwrap();
    let not_applied = fixtures.join("thinking-not-applied");
    fs::write(&not_applied, []).unwrap();
    let error = send("thinking-not-applied", &gemini.id, "xhigh")
        .await
        .unwrap_err();
    assert_eq!(error.code, "provider_unavailable");
    fs::remove_file(not_applied).unwrap();
    assert!(!fixtures.join("google-turns.jsonl").exists());
    assert!(reopened
        .store
        .get_chat(&thread.id)
        .unwrap()
        .unwrap()
        .messages
        .is_empty());
    for (id, model, level) in [
        ("thinking-selected", gemini.id.as_str(), "xhigh"),
        ("thinking-default", gemini.id.as_str(), ""),
        ("thinking-fixed", fixed.id.as_str(), "off"),
    ] {
        send(id, model, level).await.unwrap();
        drain(&reopened).await;
    }
    let chat = reopened.store.get_chat(&thread.id).unwrap().unwrap();
    let answers: Vec<_> = chat
        .messages
        .iter()
        .filter_map(|message| message.execution_model.as_ref())
        .collect();
    assert_eq!(
        answers
            .iter()
            .map(|lock| lock.thinking_level.as_str())
            .collect::<Vec<_>>(),
        ["xhigh", "low", "off"]
    );
    for lock in answers {
        lock.validate().unwrap();
    }
    let receipts: Vec<serde_json::Value> = fs::read_to_string(fixtures.join("google-turns.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 3);
    assert_eq!(receipts[0]["thought"], "extra");
    assert_eq!(receipts[1]["thought"], "low");
    assert_eq!(receipts[2]["model"], "fixture-fixed");
    assert!(receipts[2]["thought"].is_null());
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn research_chat_switches_from_google_to_chatgpt_and_back_after_restart() {
    use crate::commands::{
        chat_runtime::{send_chat, ChatEventSink},
        provider_runtimes::google,
    };
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    initialized_workspace(&workspace, "switch");
    let app = temp.path().join("app");
    let mut state = AppState::for_persistent_test(app.clone());
    install_chat_rpc_fixture(
        &mut state,
        temp.path(),
        include_str!("fixtures/model_gone_pi.py"),
    );
    install_model_gone_catalog(&state);
    fs::write(state.pi_agent_data_dir().unwrap().join("auth.json"),
        r#"{"openai":{"type":"oauth","access":"fixture","refresh":"fixture","expires":4102444800000}}"#).unwrap();
    let fixtures = install_google_fixture(&state);
    let view = link_google_fixture(&state).await.unwrap();
    let gemini = &view
        .models
        .iter()
        .find(|model| model.provider == google::PROVIDER)
        .unwrap()
        .id;
    let owner = profile("loupist-switch", &workspace, 1);
    seed_profile(state.store.as_ref(), &owner);
    let thread = chat("chat-switch", &owner.id, 1);
    state.store.create_chat(&thread).unwrap();
    let request = |id: &str, model: &str, text: &str, plan: Option<String>| ChatSendRequest {
        model_profile_id: model.into(),
        thinking_level: "off".into(),
        plan_provider: plan,
        ..send_request(id, &owner.id, &thread.id, text)
    };
    for (id, model, text, plan) in [
        (
            "switch-a1",
            gemini.as_str(),
            "first synthetic question",
            None,
        ),
        (
            "switch-b",
            "openai/gpt-6.1-sol",
            "middle synthetic question",
            Some("openai".into()),
        ),
    ] {
        send_chat(
            request(id, model, text, plan),
            ChatEventSink::new(|_| Ok(())),
            &state,
            None,
        )
        .await
        .unwrap();
        drain(&state).await;
    }
    let pi = fs::read_to_string(temp.path().join("gpt-6.1-sol-prompt.txt")).unwrap();
    assert!(pi.contains("Google fixture answered first synthetic question"));
    assert!(pi.contains("middle synthetic question"));
    state.close_after_turns_for_restart_test().await;
    let reopened = AppState::for_persistent_test(app);
    send_chat(
        request("switch-a2", gemini, "final synthetic question", None),
        ChatEventSink::new(|_| Ok(())),
        &reopened,
        None,
    )
    .await
    .unwrap();
    drain(&reopened).await;
    let chat = reopened.store.get_chat(&thread.id).unwrap().unwrap();
    let texts: Vec<_> = chat.messages.iter().map(|m| m.content.as_str()).collect();
    assert_eq!(
        texts,
        [
            "first synthetic question",
            "Google fixture answered first synthetic question",
            "middle synthetic question",
            "Answered on Auto.",
            "final synthetic question",
            "Google fixture answered final synthetic question"
        ]
    );
    let receipts: Vec<serde_json::Value> = fs::read_to_string(fixtures.join("google-turns.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 2);
    assert_ne!(receipts[0]["session"], receipts[1]["session"]);
    let history_prompt = receipts[1]["prompt"][0]["text"].as_str().unwrap();
    for text in &texts[..4] {
        assert!(
            history_prompt.contains(text),
            "expected cold history prompt to preserve {text:?}"
        );
    }
    // A model change while streaming cannot redirect the in-flight Google turn.
    let waiting = fixtures.join("google-waiting");
    send_chat(
        request("switch-stop", gemini, "wait for a synthetic stop", None),
        ChatEventSink::new(move |event| {
            if serde_json::to_string(&event)
                .is_ok_and(|payload| payload.contains("text before Stop"))
            {
                fs::write(&waiting, []).unwrap();
            }
            Ok(())
        }),
        &reopened,
        None,
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !fixtures.join("google-waiting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(google::forget(&reopened).is_err());
    assert!(send_chat(
        request(
            "switch-busy",
            "openai/gpt-6.1-sol",
            "must never launch while busy",
            Some("openai".into())
        ),
        ChatEventSink::new(|_| Ok(())),
        &reopened,
        None
    )
    .await
    .is_err());
    reopened
        .cancel_run("switch-stop", crate::runs::coordinator::RunKind::Chat)
        .await
        .unwrap();
    drain(&reopened).await;
    let stopped = reopened.store.get_chat(&thread.id).unwrap().unwrap();
    assert_eq!(stopped.messages.len(), 8);
    assert_eq!(
        stopped.messages.last().unwrap().status,
        crate::domain::ChatMessageStatus::Aborted
    );
    let stopped_reply = stopped.messages.last().unwrap();
    assert!(
        stopped_reply.content == crate::domain::STOPPED_REPLY_CONTENT
            || stopped_reply.content == "text before Stop"
    );
    assert!(serde_json::to_string(stopped_reply)
        .unwrap()
        .contains("text before Stop"));
    // Official login can change the vendor account before model discovery fails.
    fs::write(fixtures.join("session-refused"), []).unwrap();
    assert!(link_google_fixture(&reopened).await.is_err());
    assert!(!google::offered(&reopened, "fixture-gemini"));
    fs::remove_file(fixtures.join("session-refused")).unwrap();
    let (_cancel_sender, mut cancel) = tokio::sync::watch::channel(false);
    assert!(
        google::open(&reopened, "fixture-gemini", "off", &mut cancel)
            .await
            .is_err()
    );
    link_google_fixture(&reopened).await.unwrap();
    assert!(google::offered(&reopened, "fixture-gemini"));
    reopened.provider_support.mark_google_shutdown_unconfirmed();
    assert!(
        google::open(&reopened, "fixture-gemini", "off", &mut cancel)
            .await
            .is_err()
    );
    assert!(link_google_fixture(&reopened).await.is_err());
    google::forget(&reopened).unwrap();
    assert!(send_chat(
        request("switch-forgotten", gemini, "must never fall back", None),
        ChatEventSink::new(|_| Ok(())),
        &reopened,
        None
    )
    .await
    .is_err());
    assert_eq!(
        reopened
            .store
            .get_chat(&thread.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        8
    );
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn google_antigravity_acp_stream_checks_mcp_permissions_and_settles_staged_saves() {
    use crate::commands::{
        bot_inbox::{submit, BotInboxDraft, BotInboxSubmitRequest},
        chat_runtime::{send_chat, ChatEventSink},
        provider_runtimes::google,
    };

    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    initialized_workspace(&workspace, "google-mcp");
    for path in ["first-source.txt", "second-source.txt"] {
        fs::write(workspace.join(path), format!("Evidence from {path}")).unwrap();
    }
    let app = temp.path().join("app");
    let state = AppState::for_persistent_test(app);
    let fixtures = install_google_fixture(&state);
    fs::write(fixtures.join("thinking-config"), []).unwrap();
    let view = link_google_fixture(&state).await.unwrap();
    let gemini = view
        .models
        .iter()
        .find(|model| model.provider == google::PROVIDER && model.reasoning)
        .unwrap()
        .id
        .clone();
    assert!(state
        .pi_execution(&gemini, "low", &Default::default())
        .is_err());

    // The replacement ACP child must pass the actual MCP socket's peer-PID check.
    fs::write(fixtures.join("bind-failures"), "1").unwrap();
    let owner = profile("loupist-google-mcp", &workspace, 1);
    seed_profile(state.store.as_ref(), &owner);
    let thread = chat("chat-google-mcp", &owner.id, 1);
    state.store.create_chat(&thread).unwrap();

    // 1. Live AF_UNIX MCP tool execution + staged save commit + image block forwarding
    let seen_events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink_events = std::sync::Arc::clone(&seen_events);
    let mut img_req = send_request(
        "google-mcp-commit",
        &owner.id,
        &thread.id,
        "exercise-mcp-tool",
    );
    img_req.use_memory = true;
    img_req.update_memory = true;
    img_req.model_profile_id = gemini.clone();
    img_req.thinking_level = "xhigh".into();
    img_req.attachments = vec![crate::commands::types::ChatAttachmentInput {
        filename: "chart.png".into(),
        media_type: "image/png".into(),
        data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=".into(),
    }];
    send_chat(
        img_req,
        ChatEventSink::new(move |event| {
            sink_events.lock().unwrap().push(event);
            Ok(())
        }),
        &state,
        None,
    )
    .await
    .unwrap();
    drain(&state).await;

    assert_eq!(
        fs::read_to_string(workspace.join("google-note.txt")).unwrap(),
        "written via mcp"
    );
    let after_commit = state.store.get_chat(&thread.id).unwrap().unwrap();
    let reply = after_commit.messages.last().unwrap();
    assert_eq!(reply.content, "Google fixture completed MCP tool turn.");
    assert_eq!(
        reply.execution_model.as_ref().unwrap().thinking_level,
        "xhigh"
    );
    let evidence_items: Vec<_> = reply
        .progress
        .as_ref()
        .unwrap()
        .items
        .iter()
        .filter_map(|item| match item {
            crate::chat::progress::ChatProgressItem::Tool {
                tool_name,
                target,
                result_ids,
                ..
            } if tool_name.as_deref() == Some("workspace_capture") => {
                Some((target.as_deref(), result_ids))
            }
            _ => None,
        })
        .collect();
    assert_eq!(evidence_items.len(), 2);
    for path in ["first-source.txt", "second-source.txt"] {
        let evidence = reply
            .evidence_refs
            .iter()
            .find(|item| item.title == path)
            .unwrap();
        let (_, ids) = evidence_items
            .iter()
            .find(|(target, _)| *target == Some(path))
            .unwrap();
        assert_eq!(ids.as_slice(), std::slice::from_ref(&evidence.id));
    }
    let perf = reply.performance.as_ref().unwrap();
    assert_eq!(perf.input_tokens, 120);
    assert_eq!(perf.output_tokens, 55);
    assert_eq!(perf.cache_read_tokens, 20);
    let receipts: Vec<serde_json::Value> = fs::read_to_string(fixtures.join("google-turns.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts[0]["mcp"]["disable_built_in_tools"], true);
    assert!(receipts[0]["prompt"]
        .as_array()
        .unwrap()
        .iter()
        .any(|block| block["type"] == "image"));
    let notes_after_commit = {
        let conn = state.store.lock_loupist(&owner.id).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM knowledge_research_records",
                [],
                |row| row.get(0),
            )
            .unwrap();
        count
    };
    assert_eq!(notes_after_commit, 1);

    // 2. Abort after MCP tool execution drops uncommitted staged saves while file write survives
    fs::write(workspace.join("google-note.txt"), "before abort").unwrap();
    let abort_thread = chat("chat-google-mcp-abort", &owner.id, 2);
    state.store.create_chat(&abort_thread).unwrap();
    let mut abort_req = send_request(
        "google-mcp-abort",
        &owner.id,
        &abort_thread.id,
        "exercise-abort-tool",
    );
    abort_req.use_memory = true;
    abort_req.update_memory = true;
    abort_req.model_profile_id = gemini.clone();
    abort_req.thinking_level = "low".into();
    send_chat(abort_req, ChatEventSink::new(|_| Ok(())), &state, None)
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !fixtures.join("mcp-tool-ran").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    state
        .cancel_run("google-mcp-abort", crate::runs::coordinator::RunKind::Chat)
        .await
        .unwrap();
    drain(&state).await;
    assert_eq!(
        fs::read_to_string(workspace.join("google-note.txt")).unwrap(),
        "written via mcp"
    );
    let notes_after_abort = {
        let conn = state.store.lock_loupist(&owner.id).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM knowledge_research_records",
                [],
                |row| row.get(0),
            )
            .unwrap();
        count
    };
    assert_eq!(notes_after_abort, 1);

    // 3. Rich Bot inbox draft (with attachment + as_of) is accepted
    submit(
        &state,
        BotInboxSubmitRequest {
            loupist_id: owner.id.clone(),
            client_uuid: uuid::Uuid::new_v4().to_string(),
            draft: BotInboxDraft {
                plan_provider: None,
                prompt: "Analyze chart".into(),
                use_memory: true,
                update_memory: true,
                as_of: Some("2025-12-31".into()),
                model_profile_id: gemini,
                thinking_level: "low".into(),
                run_options: Default::default(),
                mentioned_connection_ids: Vec::new(),
                attachments: vec![attachment_input("note.txt", "text/plain", b"hello")],
                pins: Vec::new(),
                selected_artifact: None,
                deep_research: None,
            },
        },
    )
    .unwrap();
    state.close_after_turns_for_restart_test().await;
}
