//! Tauri runs a synchronous command inside IPC dispatch, which in the app is
//! the main thread: AppKit, accessibility and every click wait for it. These
//! commands are the ones the renderer sends while World publishes a Source
//! and a session runs. Fill both the writer and the bounded WAL reader pool
//! so slow database admission exercises every command's dispatch boundary.
use std::sync::{mpsc, Arc, Barrier};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponse};
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::Manager;

use crate::app::AppState;

const LOUPIST: &str = "loupist-busy";
const HOLD: Duration = Duration::from_millis(400);
/// Far below the hold: a dispatch that ran the body inline would take it all.
const DISPATCH_BUDGET: Duration = Duration::from_millis(150);

fn requests(chat_id: &str) -> Vec<(&'static str, Value)> {
    vec![
        // The Library's and the Chat's Map polls, once per followed job.
        (
            "knowledge_graph_job",
            json!({"request": {"loupistId": LOUPIST, "jobId": "job-missing"}}),
        ),
        // The composer saves the unsent text while the user types.
        (
            "chat_draft_write",
            json!({"request": {"loupist_id": LOUPIST, "thread_id": chat_id}, "draft": {"prompt": "draft"}}),
        ),
        (
            "chat_draft_read",
            json!({"request": {"loupist_id": LOUPIST, "thread_id": chat_id}}),
        ),
        // A finished answer asks what it taught the Loupist.
        (
            "memory_learned",
            json!({"request": {"loupistId": LOUPIST, "messageIds": ["message-missing"]}}),
        ),
        // The sidebar's Schedule badge.
        ("inbox_unread_counts", json!({})),
        // Map, Lens and Library lists.
        ("principle_list", json!({"request": {"loupistId": LOUPIST}})),
        ("journal_list", json!({"request": {"loupistId": LOUPIST}})),
        (
            "learning_review_list",
            json!({"request": {"loupistId": LOUPIST}}),
        ),
        (
            "scheduled_proposal_set_declined",
            json!({"request": {"loupist_id": LOUPIST, "task_id": "missing", "visit": 1, "declined": true}}),
        ),
        (
            "scheduled_proposal_visit_end",
            json!({"request": {"loupist_id": LOUPIST, "visit": 1}}),
        ),
        (
            "attention_item_dismiss",
            json!({"request": {"kind": "offer", "loupist_id": LOUPIST, "record_id": "missing"}}),
        ),
        (
            "bot_ask_answer",
            json!({"request": {"loupistId": LOUPIST, "askId": "missing", "choice": 0}}),
        ),
    ]
}

fn app(state: AppState) -> (tauri::App<MockRuntime>, tauri::WebviewWindow<MockRuntime>) {
    let app = mock_builder()
        .invoke_handler(tauri::generate_handler![
            crate::commands::knowledge::knowledge_graph_job,
            crate::commands::workspace_ui::chat_draft_write,
            crate::commands::workspace_ui::chat_draft_read,
            crate::commands::knowledge::memory_learned,
            crate::briefings::commands::inbox_unread_counts,
            crate::commands::knowledge::principles::principle_list,
            crate::commands::knowledge::journal::journal_list,
            crate::commands::knowledge::method_learning::learning_review_list,
            crate::commands::scheduled_tasks::scheduled_proposal_visit_start,
            crate::commands::scheduled_tasks::scheduled_proposal_set_declined,
            crate::commands::scheduled_tasks::scheduled_proposal_visit_end,
            crate::commands::attention::attention_item_dismiss,
            crate::commands::cards::bot_ask_answer,
            crate::commands::open_external_url,
        ])
        .build(mock_context(noop_assets()))
        .unwrap();
    assert!(app.manage(state));
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    (app, webview)
}

fn dispatch(
    webview: &tauri::WebviewWindow<MockRuntime>,
    command: &str,
    body: Value,
) -> mpsc::Receiver<(InvokeResponse, Instant)> {
    let (sender, receiver) = mpsc::channel();
    webview.clone().on_message(
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
        Box::new(move |_webview, _command, response, _callback, _error| {
            let _ = sender.send((response, Instant::now()));
        }),
    );
    receiver
}

#[test]
fn renderer_commands_during_world_publication_leave_the_dispatching_thread_free() {
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    crate::test_fixtures::create_folder_loupist(
        state.store.as_ref(),
        LOUPIST,
        &temporary.path().join("workspace"),
    );
    let chat = crate::test_fixtures::chat_session("chat-busy", LOUPIST);
    state.store.create_chat(&chat).unwrap();
    let holder = state.clone();
    let (_app, webview) = app(state);

    // The renderer registers its visit before it can decline a proposal or
    // finish that visit. Otherwise both commands can return without any I/O.
    let visit = dispatch(
        &webview,
        "scheduled_proposal_visit_start",
        json!({"request": {"loupist_id": LOUPIST, "visit": 1}}),
    );
    assert!(matches!(
        visit.recv_timeout(Duration::from_secs(10)).unwrap().0,
        InvokeResponse::Ok(_)
    ));
    let mut blocked = Vec::new();
    for (command, body) in requests(&chat.id) {
        // Saturate this owner's pool as well as its writer. A sync reader
        // would otherwise appear fast solely because WAL let it through.
        let started = Arc::new(Barrier::new(2));
        let held = started.clone();
        let store = holder.store.clone();
        let writer = std::thread::spawn(move || {
            let _readers: Vec<_> = (0..4)
                .map(|_| store.lock_loupist_read(LOUPIST).unwrap())
                .collect();
            let connection = store.lock_loupist(LOUPIST).unwrap();
            connection.execute_batch("BEGIN IMMEDIATE").unwrap();
            held.wait();
            std::thread::sleep(HOLD);
            connection.execute_batch("ROLLBACK").unwrap();
            Instant::now()
        });
        started.wait();
        let asked = Instant::now();
        let reply = dispatch(&webview, command, body);
        let dispatch_took = asked.elapsed();
        let released = writer.join().unwrap();
        if dispatch_took >= DISPATCH_BUDGET {
            blocked.push(format!("{command} ({dispatch_took:?})"));
        }
        let (response, at) = reply
            .recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|_| panic!("{command} never answered"));
        assert!(
            at >= released,
            "{command} answered before the occupied handles drained"
        );
        if let InvokeResponse::Err(error) = &response {
            let text = error.0.to_string();
            assert!(
                !text.contains("invalid args") && !text.contains("missing required key"),
                "{command} rejected its request instead of running: {text}"
            );
        }
    }
    assert!(
        blocked.is_empty(),
        "these commands held the dispatching thread behind the store lock: {}",
        blocked.join(", ")
    );
}

#[test]
fn external_browser_launch_leaves_the_dispatching_thread_free() {
    const URL: &str = "https://example.invalid/test-browser-dispatch";
    struct ResetLauncher;
    impl Drop for ResetLauncher {
        fn drop(&mut self) {
            *crate::web::external_browser::TEST_LAUNCH.lock().unwrap() = None;
        }
    }

    *crate::web::external_browser::TEST_LAUNCH.lock().unwrap() =
        Some((URL, || std::thread::sleep(HOLD)));
    let _reset = ResetLauncher;
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    let (_app, webview) = app(state);
    let asked = Instant::now();
    let reply = dispatch(&webview, "open_external_url", json!({"url": URL}));
    assert!(asked.elapsed() < DISPATCH_BUDGET);
    let (response, finished) = reply.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(matches!(response, InvokeResponse::Ok(_)));
    assert!(finished.duration_since(asked) >= HOLD);
}

#[test]
fn world_status_reads_the_committed_folder_while_a_write_is_open() {
    use crate::commands::knowledge::{
        catalog, graph_settings, host_world_jobs, knowledge_blobs_for_loupist,
        with_loupist_knowledge, KnowledgeCatalogRequest,
    };
    use crate::knowledge::{
        load_settings, store_settings, CreateRecord, KnowledgeWrite, RecordKind,
    };

    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    state
        .set_model_catalog(crate::providers::catalog::ModelCatalog { models: Vec::new() })
        .unwrap();
    crate::test_fixtures::create_folder_loupist(
        state.store.as_ref(),
        LOUPIST,
        &temporary.path().join("workspace"),
    );
    with_loupist_knowledge(&state, LOUPIST, |tx, blobs| {
        let mut settings = load_settings(tx, LOUPIST)?;
        settings.enrichment_enabled = false;
        store_settings(tx, LOUPIST, &settings)?;
        KnowledgeWrite::bind(tx, blobs).create_record(CreateRecord {
            loupist_id: LOUPIST.into(),
            kind: RecordKind::World,
            title: "Committed World".into(),
            at_ms: 1,
        })
    })
    .unwrap();

    // A catalog with no queued Sources does not need the cross-folder admission snapshot.
    let blobs = knowledge_blobs_for_loupist(&state, LOUPIST).unwrap();
    let claims = crate::scheduled_tasks::allowance::lock_claims().unwrap();
    let mut writer = state.store.lock_loupist(LOUPIST).unwrap();
    let tx = writer.transaction().unwrap();
    let mut settings = load_settings(&tx, LOUPIST).unwrap();
    settings.enrichment_enabled = true;
    store_settings(&tx, LOUPIST, &settings).unwrap();
    KnowledgeWrite::bind(&tx, &blobs)
        .create_record(CreateRecord {
            loupist_id: LOUPIST.into(),
            kind: RecordKind::Source,
            title: "Uncommitted Source".into(),
            at_ms: 2,
        })
        .unwrap();

    let (send, receive) = mpsc::channel();
    let catalog_state = state.clone();
    let catalog_reader = std::thread::spawn(move || {
        let page = catalog(
            &catalog_state,
            KnowledgeCatalogRequest {
                loupist_id: LOUPIST.into(),
            },
        );
        let _ = send.send(page);
    });
    let (send, read_settings) = mpsc::channel();
    let readiness_state = state.clone();
    let readiness_reader = std::thread::spawn(move || {
        let _ = send.send((
            graph_settings(&readiness_state, LOUPIST),
            host_world_jobs(&readiness_state, LOUPIST),
        ));
    });
    let page = receive.recv_timeout(Duration::from_secs(2));
    let readiness = read_settings.recv_timeout(Duration::from_secs(2));
    tx.rollback().unwrap();
    drop(writer);
    drop(claims);
    catalog_reader.join().unwrap();
    readiness_reader.join().unwrap();

    let page = page
        .expect("World catalog waited for the writer or the allowance lock")
        .unwrap();
    assert_eq!(page.worlds[0].title, "Committed World");
    assert!(page.sources.is_empty());
    assert!(page.map_content_version.is_none());
    let (readiness, jobs) = readiness.expect("World readiness or jobs waited for a lock");
    assert_eq!(readiness.unwrap().readiness.status, "disabled");
    assert_eq!(jobs.unwrap(), json!([]));
}

#[test]
fn workspace_threads_project_committed_memory_while_a_write_is_open() {
    use crate::commands::types::{SaveItemOutcome, SaveItemStatus};
    use crate::domain::{ChatRole, DiscardedMemoryKind};
    use crate::test_fixtures::{chat_message, chat_session, create_folder_loupist};

    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    create_folder_loupist(
        state.store.as_ref(),
        LOUPIST,
        &temporary.path().join("workspace"),
    );
    let mut chat = chat_session("chat-hydration", LOUPIST);
    chat.messages = vec![
        chat_message("request", ChatRole::User, "Save this principle."),
        chat_message("reply", ChatRole::Assistant, "Saved."),
    ];
    state.store.create_chat(&chat).unwrap();
    let saved = SaveItemOutcome {
        item_ref: "save-hydration".into(),
        ordinal: 0,
        kind: DiscardedMemoryKind::Principle,
        title: "Check the source".into(),
        outcome: SaveItemStatus::Applied,
        target: None,
        revision: None,
    };
    let mut writer = state.store.lock_loupist(LOUPIST).unwrap();
    let tx = writer.transaction().unwrap();
    crate::store::save_outcomes::write_item_outcomes(
        &tx,
        &chat,
        "reply",
        std::slice::from_ref(&saved),
        &state.credential_environment,
    )
    .unwrap();
    tx.commit().unwrap();
    let tx = writer.transaction().unwrap();
    crate::store::save_outcomes::forget_thread(&tx, LOUPIST, &chat.id).unwrap();

    let reader_state = state.clone();
    let (send, receive) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let result = crate::commands::loupist::thread_dtos(&reader_state, LOUPIST, &[chat]);
        let _ = send.send(result);
    });
    let threads = receive.recv_timeout(Duration::from_secs(2));
    tx.rollback().unwrap();
    drop(writer);
    reader.join().unwrap();

    let threads = threads.expect("workspace Chat hydration waited for the writer");
    assert_eq!(threads[0].messages[1].item_outcomes, Some(vec![saved]));
}

#[test]
fn catalog_map_content_version_tracks_inputs_without_queue_progress() {
    use crate::commands::knowledge::{catalog, with_loupist_knowledge, KnowledgeCatalogRequest};
    use crate::knowledge::principles::{principle_save, PrincipleInput};

    const OTHER: &str = "loupist-other";
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    for owner in [LOUPIST, OTHER] {
        crate::test_fixtures::create_folder_loupist(
            state.store.as_ref(),
            owner,
            &temporary.path().join(owner),
        );
    }
    let version = || {
        // The first bind may still be checking the database on a background thread.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let page = catalog(
                &state,
                KnowledgeCatalogRequest {
                    loupist_id: LOUPIST.into(),
                },
            )
            .unwrap();
            if let Some(version) = page.map_content_version {
                break version;
            }
            assert!(
                Instant::now() < deadline,
                "stable catalog never received a Map token"
            );
            std::thread::yield_now();
        }
    };
    let initial = version();
    assert_eq!(initial, version());
    with_loupist_knowledge(&state, LOUPIST, |tx, _| {
        tx.execute(
            "INSERT INTO knowledge_graph_outbox VALUES ('job-progress',?1,'world','revision','running','{}','digest',1)",
            [LOUPIST],
        )?;
        tx.execute("UPDATE knowledge_graph_outbox SET status='completed' WHERE job_id='job-progress'", [])?;
        Ok(())
    }).unwrap();
    assert_eq!(
        initial,
        version(),
        "job progress alone changed the Map token"
    );
    state
        .store
        .seed_followed_listing(OTHER, "PEER", "NASDAQ", None)
        .unwrap();
    assert_eq!(
        initial,
        version(),
        "a different Loupist's watch changed the Map token"
    );
    state
        .store
        .seed_followed_listing(LOUPIST, "HOME", "NASDAQ", None)
        .unwrap();
    let followed = version();
    assert_ne!(initial, followed);

    let principle = with_loupist_knowledge(&state, LOUPIST, |tx, _| {
        principle_save(
            tx,
            LOUPIST,
            None,
            None,
            PrincipleInput {
                statement: "Read the original Source".into(),
                kind: None,
                title: None,
                why: None,
                example: None,
                origin: "settings".into(),
                origin_chat_id: None,
                origin_message_id: None,
            },
            2,
        )
    })
    .unwrap();
    let filed = version();
    assert_ne!(followed, filed);

    let path = state
        .store
        .loupist_data_dir(LOUPIST)
        .unwrap()
        .join("loupist.sqlite3");
    let separate = rusqlite::Connection::open(path).unwrap();
    separate
        .execute(
            "UPDATE knowledge_lens_metadata SET title='Separate connection' WHERE record_id=?1",
            [&principle.record_id],
        )
        .unwrap();
    let external_edit = version();
    assert_ne!(filed, external_edit);

    let file_journal = || {
        with_loupist_knowledge(&state, LOUPIST, |tx, _| {
            tx.execute(
                "INSERT INTO knowledge_journals VALUES ('journal','research',?1,?2,'digest',3)",
                rusqlite::params![
                    LOUPIST,
                    json!({
                        "journalId": "journal", "researchId": "research", "loupistId": LOUPIST,
                        "judgment": "Read the evidence", "reasoning": "Check the original",
                        "inputs": {"sources": [], "worlds": [], "lenses": [], "earlier": []},
                        "inputDigest": "digest", "createdAtMs": 3, "updatedAtMs": 3,
                        "originChatId": null, "archived": false,
                    })
                    .to_string()
                ],
            )?;
            Ok(())
        })
        .unwrap()
    };
    let mut prior = external_edit;
    for _ in 0..2 {
        file_journal();
        let journal = version();
        assert_ne!(prior, journal);
        with_loupist_knowledge(&state, LOUPIST, |tx, _| {
            assert_eq!(
                tx.prepare_cached("DELETE FROM knowledge_journals")?
                    .execute([])?,
                1
            );
            Ok(())
        })
        .unwrap();
        prior = version();
        assert_ne!(
            journal, prior,
            "a cached bulk Journal delete must invalidate the Map"
        );
    }
}

#[test]
fn folder_map_observation_does_not_interfere_with_ddl() {
    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    crate::test_fixtures::create_folder_loupist(
        state.store.as_ref(),
        LOUPIST,
        &temporary.path().join("workspace"),
    );
    let db = state.store.lock_loupist(LOUPIST).unwrap();
    db.execute_batch(
        "CREATE TABLE drop_fixture (content TEXT);
         CREATE TRIGGER drop_guard BEFORE INSERT ON drop_fixture
         BEGIN SELECT RAISE(ABORT, 'guarded'); END;",
    )
    .unwrap();
    assert!(db
        .execute("INSERT INTO drop_fixture VALUES ('guarded')", [])
        .is_err());
    db.execute_batch("DROP TRIGGER drop_guard; INSERT INTO drop_fixture VALUES ('kept');")
        .unwrap();
    assert_eq!(
        db.query_row("SELECT content FROM drop_fixture", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "kept"
    );
    db.execute_batch("DROP TABLE drop_fixture").unwrap();
    let objects: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('drop_fixture', 'drop_guard')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(objects, 0);
}

#[test]
fn folder_map_tokens_resume_after_lazy_world_index_and_rowidless_writes() {
    use crate::commands::knowledge::with_loupist_knowledge;

    let temporary = tempfile::tempdir().unwrap();
    let state = AppState::for_folder_test(temporary.path().join("app"));
    crate::test_fixtures::create_folder_loupist(
        state.store.as_ref(),
        LOUPIST,
        &temporary.path().join("workspace"),
    );
    let version = || {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let reader = state.store.lock_loupist_read(LOUPIST).unwrap();
            if let Some(stamp) = reader.map_content_stamp() {
                break stamp;
            }
            assert!(
                Instant::now() < deadline,
                "idle writer never produced a Map stamp"
            );
            drop(reader);
            std::thread::yield_now();
        }
    };
    let before = version();
    with_loupist_knowledge(&state, LOUPIST, |tx, _| {
        crate::knowledge::world_extract::ensure_index_fixture(tx)?;
        let fts_shadow_exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_list
              WHERE type = 'shadow' AND wr AND name = 'world_index_node_text_idx')",
            [],
            |row| row.get(0),
        )?;
        assert!(fts_shadow_exists);
        Ok(())
    })
    .unwrap();
    let indexed = version();
    assert_ne!(before, indexed);
    assert_eq!(indexed, version());

    with_loupist_knowledge(&state, LOUPIST, |tx, _| {
        tx.execute_batch("CREATE TABLE map_without_rowid (id INTEGER PRIMARY KEY) WITHOUT ROWID")?;
        Ok(())
    })
    .unwrap();
    let mut prior = version();
    for id in [1, 2] {
        with_loupist_knowledge(&state, LOUPIST, |tx, _| {
            tx.prepare_cached("INSERT INTO map_without_rowid VALUES (?1)")?
                .execute([id])?;
            Ok(())
        })
        .unwrap();
        let revised = version();
        assert_ne!(prior, revised);
        assert_eq!(revised, version());
        prior = revised;
    }
}
