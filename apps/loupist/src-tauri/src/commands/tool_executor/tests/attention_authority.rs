//! Authority is tested with a real earlier Home card. Every refused call must
//! leave exactly that card open. Resolve the listed id, which may be opaque.
use super::*;
use crate::{
    agent_harness::native_policy::NativeRoots,
    chat::{cards, surface::ChatSurface},
};

const HOME: &str = "home-loupist-a";
const MATERIAL: &str = "The quarterly report records a decrease in port operating costs.";

fn tool(name: &str) -> ToolMethod {
    ToolMethod::from_tool_name(name).unwrap_or_else(|| panic!("{name} must be registered"))
}

struct Turn {
    temporary: tempfile::TempDir,
    executor: AppToolExecutor,
    policy: ToolPolicy,
    item_id: String,
}

impl Turn {
    async fn start() -> Self {
        let temporary = tempfile::tempdir().unwrap();
        let state = seeded_state(&temporary);
        let workspace = temporary.path().join("loupist");
        let app = temporary.path().join("app");
        let agent_skills = temporary.path().join("bundled/skills");
        std::fs::create_dir_all(&agent_skills).unwrap();
        std::fs::create_dir_all(app.join("attachments")).unwrap();
        let mut home = chat(HOME, "loupist-a", 1);
        let ask = cards::prepare_ask(cards::AskInput {
            question: "Which measure?".into(),
            options: vec!["Revenue".into(), "Cash".into()],
            recommended: 0,
        })
        .unwrap();
        let now = now_ms();
        home.messages = vec![
            ChatMessage {
                ask: Some(crate::domain::HomeAsk {
                    resolved_at_ms: None,
                    created_at_ms: now - 60_000,
                    ..ask
                }),
                created_at_ms: now - 60_000,
                ..chat_message("previous-reply", ChatRole::Assistant, "Which measure?")
            },
            ChatMessage {
                created_at_ms: now,
                ..chat_message("user", ChatRole::User, &format!("Choose cash. {MATERIAL}"))
            },
        ];
        home.updated_at_ms = now;
        state.store.create_chat(&home).unwrap();
        let capture = ToolCapture {
            surface: Some(ChatSurface::Bot),
            bound_chat_id: Some(HOME.into()),
            principle_user_message_id: Some("user".into()),
            native: NativeGate::for_turn(
                NativeRoots::new(
                    &workspace,
                    &app,
                    &app,
                    &workspace.join(".loupist"),
                    &app.join("scratch"),
                    &app.join("attachments"),
                    None,
                )
                .with_agent_skills(&temporary.path().join("bundled/skills")),
            ),
            ..ToolCapture::for_chat("current-reply".into())
        };
        let executor = executor_for(&state, Arc::new(capture));
        let policy = ToolPolicy {
            session_id: HOME.into(),
            ..policy(true, true)
        };
        let list = executor
            .execute(&policy, tool("attention_list"), json!({}))
            .await
            .unwrap();
        let items = list["items"].as_array().unwrap();
        let ask = items
            .iter()
            .find(|i| i["kind"] == "ask")
            .expect("earlier ask");
        Self {
            temporary,
            executor,
            policy,
            item_id: ask["item_id"].as_str().unwrap().into(),
        }
    }

    fn capture(&mut self) -> &mut ToolCapture {
        Arc::get_mut(&mut self.executor.capture).unwrap()
    }

    async fn settle(&self, name: &str) -> Result<Value, BrokerError> {
        let mut params = json!({"item_id":self.item_id, "kind":"ask"});
        if name == "attention_resolve" {
            params["choice"] = json!(1);
        }
        self.executor
            .execute(&self.policy, tool(name), params)
            .await
    }

    fn card(&self) -> crate::domain::HomeAsk {
        self.executor
            .state
            .store
            .get_chat(HOME)
            .unwrap()
            .unwrap()
            .messages[0]
            .ask
            .clone()
            .unwrap()
    }

    async fn refused(&self, operation: &str, reason: &str) {
        let result = self.settle(operation).await;
        assert!(result.is_err(), "{operation} accepted {reason}: {result:?}");
        assert!(self.card().open(now_ms()), "{reason} changed the host card");
    }

    async fn material_pauses_settlement(&self, source: &str) {
        let error = self.settle("attention_resolve").await.expect_err(source);
        let body = crate::broker::error_body(&error);
        assert_eq!(body["next"], "Leave the item waiting on its card and tell the user, in their language and without naming a button, that they can turn it on from the card or ask again in a clean message.", "{source}: {body}");
        assert!(self.card().open(now_ms()));
        self.refused("attention_dismiss", source).await;
    }

    async fn choose(&self) {
        self.settle("attention_resolve").await.unwrap();
        assert_eq!(self.card().choice, Some(1));
    }
}

#[tokio::test]
async fn attention_mutations_require_the_direct_users_own_home_turn() {
    for case in [
        "clean",
        "session",
        "scheduled",
        "delegated",
        "price_setup",
        "no_surface",
        "unattended",
        "host_handoff",
        "policy_cutoff",
        "read_cutoff",
        "missing_binding",
        "wrong_binding",
        "other_thread",
        "absent_user",
        "missing_user",
        "assistant",
        "missing_reply",
        "scheduled_message",
        "handoff_note",
        "handoff_link",
    ] {
        let mut turn = Turn::start().await;
        match case {
            "clean" => {
                turn.choose().await;
                continue;
            }
            "session" => turn.capture().surface = Some(ChatSurface::Session),
            "scheduled" => turn.capture().surface = Some(ChatSurface::Scheduled),
            "delegated" => {
                turn.capture().surface = Some(ChatSurface::Delegated {
                    handoff_id: "h".into(),
                })
            }
            "price_setup" => turn.capture().surface = Some(ChatSurface::PriceSetup),
            "no_surface" => turn.capture().surface = None,
            "unattended" => turn.capture().unattended_run_id = Some("run".into()),
            "host_handoff" => turn.capture().host_handoff = true,
            "policy_cutoff" => turn.policy.as_of = Some("2026-04-01".into()),
            "read_cutoff" => turn.capture().as_of_turn.store(true, Ordering::Release),
            "missing_binding" => turn.capture().bound_chat_id = None,
            "wrong_binding" => turn.capture().bound_chat_id = Some("chat-a".into()),
            "other_thread" => {
                turn.capture().bound_chat_id = Some("chat-a".into());
                turn.policy.session_id = "chat-a".into();
            }
            "absent_user" => turn.capture().principle_user_message_id = None,
            "missing_user" => turn.capture().principle_user_message_id = Some("absent".into()),
            "assistant" => turn.capture().principle_user_message_id = Some("previous-reply".into()),
            "missing_reply" => turn.capture().source_message_id = None,
            "scheduled_message" | "handoff_note" | "handoff_link" => {
                let store = &turn.executor.state.store;
                let old = store.get_chat(HOME).unwrap().unwrap();
                let mut updated = old.clone();
                let message = &mut updated.messages[1];
                match case {
                    "scheduled_message" => {
                        message.scheduled = Some(crate::domain::ScheduledTurn {
                            task_id: "task-a".into(),
                            run_id: "run-a".into(),
                            task_title: "Check".into(),
                            task_kind: crate::scheduled_tasks::types::TaskKind::Custom,
                        })
                    }
                    "handoff_note" => {
                        message.handoff_note = Some(crate::domain::HandoffNote {
                            title: "Revenue".into(),
                            question: Some("Which measure?".into()),
                            brief: None,
                            untrusted_id: None,
                        })
                    }
                    _ => {
                        message.handoff_action = Some(crate::domain::HandoffAction::Link {
                            connection_id: "connection-a".into(),
                        })
                    }
                }
                store.replace_chat(&old, &updated).unwrap();
            }
            _ => unreachable!(),
        }
        for operation in ["attention_resolve", "attention_dismiss"] {
            turn.refused(operation, case).await;
        }
    }
}

#[tokio::test]
async fn pending_and_unanswered_questions_block_both_attention_mutations() {
    let turn = Turn::start().await;
    let pending = turn.executor.capture.turn_taint.begin_question();
    for tool in ["attention_resolve", "attention_dismiss"] {
        turn.refused(tool, "pending question").await;
    }
    pending.settle(false);
    for tool in ["attention_resolve", "attention_dismiss"] {
        turn.refused(tool, "unanswered question").await;
    }
}

#[tokio::test]
async fn attention_approval_distinguishes_ordinary_material_from_a_sealed_skill() {
    for case in [
        "workspace",
        "attachment",
        "grep",
        "capture",
        "import",
        "paste",
        "bundled",
    ] {
        let turn = Turn::start().await;
        let root = turn.temporary.path();
        let path = match case {
            "attachment" => root.join("app/attachments/notes.json"),
            "bundled" => root.join("bundled/skills/lens/SKILL.md"),
            _ => root.join("loupist/notes.json"),
        };
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, json!({"text":MATERIAL}).to_string()).unwrap();
        let (method, params) = match case {
            "capture" => (ToolMethod::WorkspaceCapture, json!({"path":"notes.json"})),
            "import" => (ToolMethod::DatasetImport, json!({"path":"notes.json"})),
            "paste" => (ToolMethod::PastedCapture, json!({"text":MATERIAL})),
            "grep" => (
                ToolMethod::NativeAuthorize,
                json!({"name":"grep","path":path}),
            ),
            _ => (
                ToolMethod::NativeAuthorize,
                json!({"name":"read","path":path}),
            ),
        };
        let result = turn.executor.execute(&turn.policy, method, params).await;
        assert!(
            result.is_ok(),
            "{case} did not deliver material: {result:?}"
        );
        if case == "bundled" {
            turn.choose().await;
        } else {
            turn.material_pauses_settlement(case).await;
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn attention_approval_after_python_reads_an_ordinary_workspace_file_is_refused() {
    let turn = Turn::start().await;
    fs::write(turn.temporary.path().join("loupist/note.txt"), MATERIAL).unwrap();
    let result = turn
        .executor
        .execute(
            &turn.policy,
            ToolMethod::PythonRun,
            json!({
                "code":"print(open('/workspace/note.txt').read())", "timeout_seconds":120,
            }),
        )
        .await
        .unwrap();
    assert_eq!(result["status"], "completed", "{result}");
    assert!(
        result["stdout"].as_str().unwrap().contains(MATERIAL),
        "{result}"
    );
    turn.material_pauses_settlement("WASI delivery of workspace text")
        .await;
}

#[tokio::test]
async fn an_admitted_fetch_blocks_attention_approval_even_before_it_returns() {
    let mut turn = Turn::start().await;
    turn.executor
        .capability_ids
        .insert("community.web-research".into());
    let url = "https://issuer.example/report";
    let _script = crate::web::script::install(vec![(
        url,
        vec![crate::web::script::ok("text/plain", MATERIAL)],
    )]);
    // Stop fetch at its real snapshot lookup, after admission but before it
    // can deliver a byte. Poll the approval while the first call is pending.
    let lock = turn.executor.capture.web_fetch_snapshots.lock().await;
    let fetch = turn
        .executor
        .execute(&turn.policy, ToolMethod::WebFetch, json!({"url":url}));
    tokio::pin!(fetch);
    tokio::select! {
        biased;
        result = &mut fetch => panic!("expected a fetch waiting for its snapshot: {result:?}"),
        _ = std::future::ready(()) => {}
    }
    let approve = turn.settle("attention_resolve");
    tokio::pin!(approve);
    let early = tokio::select! {
        biased;
        result = &mut approve => Some(result),
        _ = std::future::ready(()) => None,
    };
    drop(lock);
    fetch.await.unwrap();
    let outcome = match early {
        Some(done) => done,
        None => approve.await,
    };
    assert!(outcome.is_err(), "parallel approval: {outcome:?}");
    let error = turn.settle("attention_resolve").await.unwrap_err();
    assert_eq!(
        crate::broker::error_body(&error)["code"],
        "untrusted_text_paused"
    );
    assert!(turn.card().open(now_ms()));
}

#[test]
fn kis_text_routes_reserve_the_approval_pause_at_dispatch() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap()
        .block_on(check_kis_approval_pause());
}

async fn check_kis_approval_pause() {
    let mut turn = Turn::start().await;
    turn.executor
        .capability_ids
        .insert(crate::finance_data::KIS_SOURCE_ID.into());
    let read = turn.executor.execute(
        &turn.policy,
        ToolMethod::KisDividendCalendar,
        json!({"start":"2026-01-01","end":"2026-02-01","symbol":"005930"}),
    );
    tokio::pin!(read);
    // Occupy the blocking worker so the dispatcher pauses at credential lookup.
    let (release, held) = std::sync::mpsc::channel();
    let worker = tokio::task::spawn_blocking(move || held.recv());
    assert!(futures_util::poll!(&mut read).is_pending());
    release.send(()).unwrap();
    worker.await.unwrap().unwrap();
    assert!(!turn.executor.capture.turn_taint.untrusted_text());
    turn.material_pauses_settlement("pending KIS dividend read")
        .await;

    let mut turn = Turn::start().await;
    // A blank query takes the directory route through admission and exits
    // validation locally, without getting as far as the KIS network.
    turn.executor
        .capability_ids
        .insert(crate::finance_data::KIS_SOURCE_ID.into());
    assert!(turn
        .executor
        .execute(
            &turn.policy,
            ToolMethod::KisSymbolLookup,
            json!({"query":" "})
        )
        .await
        .is_err());
    assert!(!turn.executor.capture.turn_taint.untrusted_text());
    turn.material_pauses_settlement("admitted KIS directory lookup")
        .await;
}

#[tokio::test]
async fn attention_approval_only_accepts_the_numeric_provider_twin() {
    for (method, request, payload, safe) in [
        (
            ToolMethod::DartFilingRead,
            json!({"rcept_no":"20260205990221"}),
            json!({"data":{"document":{"text":MATERIAL}}}),
            false,
        ),
        (
            ToolMethod::KrxDailyQuote,
            json!({"symbol":"005930","date":"2026-10-29","market":"kospi"}),
            json!({"data":{"close":41.5}}),
            true,
        ),
    ] {
        let turn = Turn::start().await;
        let key = turn
            .executor
            .persistent_request_key(&turn.policy, method, &request, None);
        turn.executor
            .retain_dataset(
                &key,
                &payload,
                json!({"trust": if safe {"numeric"} else {"third_party_text"}}),
            )
            .unwrap();
        let mut params = request;
        params["max_age"] = json!(3600);
        turn.executor
            .execute(&turn.policy, method, params)
            .await
            .unwrap();
        if safe {
            turn.choose().await;
        } else {
            let error = turn.settle("attention_resolve").await.unwrap_err();
            assert_eq!(
                crate::broker::error_body(&error)["code"],
                "untrusted_text_paused"
            );
            assert!(turn.card().open(now_ms()));
        }
    }
}

#[tokio::test]
async fn attention_approval_after_unflagged_shared_search_is_refused() {
    let turn = Turn::start().await;
    crate::sharing::commands::add::seed_shared_pack(
        &turn.executor.state,
        "loupist-a",
        &super::shared_delivery::clean_pack(turn.temporary.path()),
    )
    .unwrap();
    let result = turn
        .executor
        .execute(
            &turn.policy,
            ToolMethod::LensSearch,
            json!({
                "query":"Berth utilization",
            }),
        )
        .await
        .unwrap();
    assert!(result.to_string().contains("<<shared id="), "{result}");
    turn.material_pauses_settlement("unflagged shared method title")
        .await;
}

#[tokio::test]
async fn attention_approval_after_a_search_snippet_is_refused() {
    let mut turn = Turn::start().await;
    turn.capture().web_search_policy = crate::web::WebSearchPolicy::ExaOnly;
    turn.executor
        .capability_ids
        .insert("community.web-research".into());
    let exa = json!({"result":{"content":[{"type":"text","text":json!({
        "results":[{"title":"Report","url":"https://issuer.example/report","text":MATERIAL}]
    }).to_string()}]}})
    .to_string();
    let _script = crate::web::script::install(vec![(
        "mcp.exa.ai/mcp",
        vec![crate::web::script::ok("application/json", exa)],
    )]);
    let read = turn
        .executor
        .execute(
            &turn.policy,
            ToolMethod::WebSearch,
            json!({"query":"Port costs"}),
        )
        .await
        .unwrap();
    assert!(read.to_string().contains(MATERIAL), "{read}");
    let error = turn.settle("attention_resolve").await.unwrap_err();
    assert_eq!(
        crate::broker::error_body(&error)["code"],
        "untrusted_text_paused"
    );
    assert!(turn.card().open(now_ms()));
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
#[tokio::test]
async fn attention_approval_checks_the_material_delivered_at_bot_launch() {
    use crate::commands::{
        chat_runtime::{send_chat, ChatEventSink},
        tests::chat_behavior::{drain, install_chat_rpc_fixture, send_request},
        ChatAttachmentInput,
    };
    for source in ["clean", "text", "image", "shared_catalog", "cold_history"] {
        let mut turn = Turn::start().await;
        let root = turn.temporary.path();
        let state = &mut turn.executor.state;
        install_chat_rpc_fixture(
            state,
            root,
            include_str!("../../tests/fixtures/bot_memory_pi.py"),
        );
        let mut catalog = state.model_catalog().unwrap();
        catalog
            .models
            .iter_mut()
            .find(|model| model.id == "fixture")
            .unwrap()
            .input
            .push("image".into());
        state.set_model_catalog(catalog).unwrap();
        let mut request = send_request("approval-launch", "loupist-a", HOME, "Choose cash.");
        request.use_memory = true;
        request.update_memory = true;
        if source == "shared_catalog" {
            crate::sharing::commands::add::seed_shared_pack(
                state,
                "loupist-a",
                &super::shared_delivery::clean_pack(root),
            )
            .unwrap();
        } else if source == "cold_history" {
            // No attachment on this send. A cold bootstrap may nonetheless
            // put an earlier attachment's bytes back into this model prompt.
            let bytes = b"Historic material canary 52381.";
            let old = state.store.get_chat(HOME).unwrap().unwrap();
            let mut history = old.clone();
            let attachment = crate::domain::ChatAttachment {
                id: "old-file".into(),
                filename: "report.txt".into(),
                media_type: "text/plain".into(),
                size_bytes: bytes.len() as u64,
                content_sha256: crate::util::sha256(bytes),
            };
            let relative = Path::new("loupists/loupist-a/attachments")
                .join(HOME)
                .join("user");
            let directory = state
                .loupist_files_root("loupist-a")
                .unwrap()
                .absolute_path(&relative)
                .unwrap();
            fs::create_dir_all(&directory).unwrap();
            fs::write(directory.join(&attachment.id), bytes).unwrap();
            history.messages[1].attachments.push(attachment);
            state.store.replace_chat(&old, &history).unwrap();
        } else if source != "clean" {
            let (filename, media_type, data) = if source == "image" {
                ("report.png", "image/png", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC")
            } else {
                ("report.txt", "text/plain", "QSBmaWxlIHJlcG9ydC4=")
            };
            request.attachments.push(ChatAttachmentInput {
                filename: filename.into(),
                media_type: media_type.into(),
                data_base64: data.into(),
            });
        }
        let calls = json!({"calls":[{"method":"attention.list","params":{}},{"method":"attention.resolve","params":{
            "kind":"ask","item_id":turn.item_id,"choice":1,
        }}]});
        fs::write(root.join("bot-memory-turn.json"), calls.to_string()).unwrap();
        send_chat(request, ChatEventSink::new(|_| Ok(())), state, None)
            .await
            .unwrap();
        drain(state).await;
        let text = fs::read_to_string(root.join("bot-memory-turns.jsonl")).unwrap();
        let delivered: Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(delivered["results"][0]["ok"], true, "{source}: {delivered}");
        assert!(
            delivered["results"][0]["result"]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| { item["kind"] == "ask" && item["item_id"] == turn.item_id }),
            "the live turn lists the target: {delivered}"
        );
        if source == "shared_catalog" {
            assert!(delivered["prompt"]
                .as_str()
                .unwrap()
                .contains("<<shared id="));
        }
        let approved = delivered["results"][1]["ok"].as_bool().unwrap();
        assert_eq!(turn.card().choice, approved.then_some(1), "{source}");
        let raw_replayed = delivered["prompt"]
            .as_str()
            .unwrap()
            .contains("Historic material canary 52381.");
        if source != "cold_history" || raw_replayed {
            assert_eq!(approved, source == "clean", "{source}: {delivered}");
        }
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64", debug_assertions))]
mod session_context {
    use super::*;
    use crate::commands::{
        chat_runtime::{send_chat, ChatEventSink},
        tests::chat_behavior::{drain, install_chat_rpc_fixture, send_request},
        ChatAttachmentInput,
    };
    use crate::domain::ChatMessageStatus;
    use crate::scheduled_tasks::{
        service,
        types::{Schedule, TaskDraft, TaskKind, TaskStatus, TaskTarget},
    };

    const URL: &str = "https://issuer.example/quarterly-report";
    const ORIGINAL: &str = "Original report answer.";

    async fn start() -> Turn {
        let mut turn = Turn::start().await;
        let state = &mut turn.executor.state;
        install_chat_rpc_fixture(
            state,
            turn.temporary.path(),
            include_str!("../../tests/fixtures/bot_memory_pi.py"),
        );
        let mut catalog = state.model_catalog().unwrap();
        catalog
            .models
            .iter_mut()
            .find(|model| model.id == "fixture")
            .unwrap()
            .input
            .push("image".into());
        state.set_model_catalog(catalog).unwrap();
        state
            .store
            .save_loupist_capability(&crate::domain::LoupistCapabilityBinding {
                loupist_id: "loupist-a".into(),
                entry_id: "community.web-research".into(),
                enabled: true,
                granted_permissions: vec!["execute".into()],
                config: Default::default(),
                updated_at_ms: 1,
            })
            .unwrap();
        turn
    }

    async fn send(
        turn: &Turn,
        id: &str,
        prompt: &str,
        script: Value,
        attachment: Option<ChatAttachmentInput>,
    ) -> (Value, crate::domain::ChatSession) {
        let root = turn.temporary.path();
        fs::write(root.join("bot-memory-turn.json"), script.to_string()).unwrap();
        let mut request = send_request(id, "loupist-a", HOME, prompt);
        request.attachments.extend(attachment);
        request.use_memory = script["memory"] == true;
        request.update_memory = request.use_memory;
        let state = &turn.executor.state;
        send_chat(request, ChatEventSink::new(|_| Ok(())), state, None)
            .await
            .unwrap();
        drain(state).await;
        let log = fs::read_to_string(root.join("bot-memory-turns.jsonl")).unwrap();
        let delivered = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        let saved = state.store.get_chat(HOME).unwrap().unwrap();
        assert_eq!(
            saved.messages.last().unwrap().status,
            ChatMessageStatus::Complete
        );
        (delivered, saved)
    }

    fn approval(turn: &Turn) -> Value {
        json!({"method":"attention.resolve","params":{
            "kind":"ask", "item_id":turn.item_id, "choice":1,
        }})
    }

    fn web_read() -> Value {
        json!({"method":"web.fetch","params":{"url":URL}})
    }

    #[tokio::test]
    async fn tainted_turns_invalidate_even_an_existing_warm_session() {
        for source in ["clean", "text", "image", "workspace", "web"] {
            let turn = start().await;
            let (initial, saved) = send(&turn, "seed", "Hello.", json!({}), None).await;
            assert!(saved.pi_session_cache.is_some(), "{source}");
            let workspace_file = turn.temporary.path().join("loupist").join("notes.txt");
            fs::write(&workspace_file, MATERIAL).unwrap();
            let _web = (source == "web").then(|| {
                crate::web::script::install(vec![(
                    URL,
                    vec![crate::web::script::ok("text/plain", MATERIAL)],
                )])
            });
            let attachment = match source {
                "text" => Some(("notes.txt", "text/plain", "QSBmaWxlIHJlcG9ydC4=")),
                "image" => Some(("notes.png", "image/png", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC")),
                _ => None,
            }.map(|(filename, media_type, data)| ChatAttachmentInput {
                filename: filename.into(),
                media_type: media_type.into(),
                data_base64: data.into(),
            });
            let calls = match source {
                "workspace" => vec![json!({"method":"native.authorize","params":{
                    "name":"read", "path":workspace_file,
                }})],
                "web" => vec![web_read()],
                _ => vec![],
            };
            let (second, saved) = send(
                &turn,
                "read",
                "Review this material.",
                json!({"calls":calls}),
                attachment,
            )
            .await;
            assert_eq!(second["session_id"], initial["session_id"], "{source}");
            for result in second["results"].as_array().unwrap() {
                assert_eq!(result["ok"], true, "{source}: {result}");
            }
            assert_eq!(
                saved.pi_session_cache.is_some(),
                source == "clean",
                "{source}"
            );

            let (third, _) = send(
                &turn,
                "approve",
                "Choose cash.",
                json!({"calls":[approval(&turn)]}),
                None,
            )
            .await;
            assert_eq!(
                third["session_id"] == second["session_id"],
                source == "clean",
                "{source}"
            );
            // A cold start restores attachments. Bot defers the externally
            // sourced answer, and raw workspace reads were in the old JSONL.
            let can_approve = matches!(source, "clean" | "workspace" | "web");
            assert_eq!(third["results"][0]["ok"], can_approve, "{source}");
            assert_eq!(turn.card().choice, can_approve.then_some(1), "{source}");
        }
    }

    #[tokio::test]
    async fn bot_schedules_recover_after_external_replies_and_require_confirmation() {
        let turn = start().await;
        let state = &turn.executor.state;
        let owner = &turn.executor.loupist_id;
        let existing = state
            .store
            .scheduled_task_create_kind(
                owner,
                "us-briefing",
                TaskDraft {
                    title: "미국 증시 오전 8시 브리핑".into(),
                    prompt: "Summarize the US market.".into(),
                    schedule: Schedule::Daily {
                        hour: 8,
                        minute: 0,
                        timezone: "Asia/Seoul".into(),
                    },
                    target: TaskTarget::Dedicated,
                    model_profile_id: "fixture".into(),
                    thinking_level: "medium".into(),
                    run_options: Default::default(),
                    use_memory: true,
                    update_memory: true,
                    status: TaskStatus::Active,
                },
                TaskKind::Briefing,
                now_ms(),
            )
            .unwrap();
        let _web = crate::web::script::install(vec![(
            URL,
            vec![crate::web::script::ok("text/plain", MATERIAL)],
        )]);
        let schedule = json!({"method":"schedule.create","params":{
            "request_key":"korea-30", "title":"국내 증시 30분 리서치", "session_mode":"fresh",
            "status":"active", "prompt":"30분마다 국내 증시 변화를 조사하고 한국어로 요약합니다.",
            "schedule":{"kind":"interval", "every_minutes":30},
        }});
        let mut program = schedules::tests::learning_program(true);
        program["title"] = json!("국내 증시 30분 학습");
        program["prompt"] = json!("30분마다 국내 증시의 변화를 조사하고 한국어로 기록합니다.");
        program["schedule"] = json!({"kind":"interval", "every_minutes":30});
        let learning = json!({"method":"learning_program.save","params":program});
        let list = json!({"method":"schedule.list","params":{}});
        let (fresh_read, first) = send(
            &turn,
            "report",
            "외부 보고서를 읽고 국내 증시 일정을 30분마다 예약해 줘.",
            json!({"calls":[web_read(), list, schedule, learning],"answer":ORIGINAL,"memory":true}),
            None,
        )
        .await;
        assert_eq!(fresh_read["results"][0]["ok"], true);
        assert_eq!(
            fresh_read["results"][1]["result"]["tasks"][0]["title"],
            existing.title
        );
        for result in &fresh_read["results"].as_array().unwrap()[2..] {
            assert_eq!(result["error"]["code"], "untrusted_text_paused", "{result}");
        }
        assert_eq!(service::list(state, owner).unwrap().len(), 1);
        let prior = first.messages.last().unwrap();
        assert!(prior.has_untrusted_text());
        assert!(first.pi_session_cache.is_none());

        let read = json!({"method":"chat.history","params":{"message_id":prior.id}});
        let (explicit_read, _) = send(
            &turn,
            "reopen-report",
            "앞선 보고서를 다시 읽은 뒤 30분 일정을 예약해 줘.",
            json!({"calls":[list, read, schedule, learning],"memory":true}),
            None,
        )
        .await;
        assert_eq!(explicit_read["results"][1]["ok"], true);
        assert!(explicit_read["results"][1]["result"]
            .to_string()
            .contains(ORIGINAL));
        for result in &explicit_read["results"].as_array().unwrap()[2..] {
            assert_eq!(result["error"]["code"], "untrusted_text_paused", "{result}");
        }
        assert_eq!(service::list(state, owner).unwrap().len(), 1);

        let (repeated, saved) = send(
            &turn,
            "repeat",
            "국내 증시 30분 리서치 일정과 학습 프로그램을 예약해 줘.",
            json!({"calls":[list, schedule, learning],"memory":true}),
            None,
        )
        .await;
        let prompt = repeated["prompt"].as_str().unwrap();
        assert!(!prompt.contains(ORIGINAL));
        assert!(prompt.contains(&prior.id) && prompt.contains("Use chat_history"));
        assert!(!saved.messages.last().unwrap().has_untrusted_text());
        assert_eq!(
            repeated["results"][0]["result"]["tasks"][0]["title"],
            existing.title
        );
        let tasks = service::list(state, owner).unwrap();
        assert_eq!(tasks.len(), 3);
        for result in &repeated["results"].as_array().unwrap()[1..] {
            assert_eq!(result["ok"], true, "{result}");
            let receipt = &result["result"];
            let id = receipt["task_id"].as_str().unwrap();
            let task = service::get(state, owner, id).unwrap();
            assert_eq!(task.schedule, Schedule::Interval { every_minutes: 30 });
            assert_eq!(task.status, TaskStatus::Paused);
            assert!(task.awaiting_confirmation);
            assert_eq!(task.next_run_at_ms, None);
            let accepted = service::confirm(state, owner, id, task.revision).unwrap();
            assert_eq!(accepted.status, TaskStatus::Active);
            assert!(!accepted.awaiting_confirmation);
            assert!(accepted.next_run_at_ms.is_some());
        }
        assert_eq!(
            service::get(state, owner, &existing.id).unwrap().title,
            existing.title
        );
    }
}
