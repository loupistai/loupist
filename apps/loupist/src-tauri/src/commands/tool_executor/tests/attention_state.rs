//! Approval and dismissal through the model-facing methods, with the same owner
//! store and card mutations as the window. Deserialize tool names so an absent
//! tool is a red behavioral contract while the baseline test binary still builds.
use super::*;
use crate::{
    broker::error_body,
    chat::{cards, surface::ChatSurface},
    scheduled_tasks::{
        questions, service,
        types::{HandoffOutcome, ScheduleReceipt, Task, TaskStatus, TriggerPhase},
    },
};

const OWNER: &str = "loupist-a";
const HOME: &str = "home-loupist-a";
const HANDOFF: &str = "bot-handoff-0ba5b88e4bf840b5ac83f83501a3b6a8";
const CONFLICT_NEXT: &str = "That waiting item already changed. Call attention_list once to read its current state before replying, and do not create a duplicate.";

struct Turn {
    executor: AppToolExecutor,
    policy: ToolPolicy,
    receipts: Arc<std::sync::Mutex<Vec<ScheduleReceipt>>>,
}

impl Turn {
    fn begin(temp: &tempfile::TempDir) -> Self {
        let (executor, mut policy) = schedules::tests::fixture(temp, true, HOME);
        policy.use_memory = true;
        policy.propose_memory_updates = true;
        let mut turn = Self {
            executor,
            policy,
            receipts: Default::default(),
        };
        turn.start("user-1", "reply-1", "Propose a check.", now_ms());
        turn
    }

    fn start(&mut self, user: &str, reply: &str, content: &str, at: i64) {
        let store = &self.executor.state.store;
        let old = store.get_chat(HOME).unwrap().unwrap();
        let mut updated = old.clone();
        let mut msg = chat_message(user, ChatRole::User, content);
        msg.created_at_ms = at;
        updated.messages.push(msg);
        updated.updated_at_ms = old.updated_at_ms.max(at);
        store.replace_chat_with(&old, &updated, |_| Ok(())).unwrap();
        let receipts = Arc::clone(&self.receipts);
        self.executor.capture = Arc::new(ToolCapture {
            source_message_id: Some(reply.into()),
            principle_user_message_id: Some(user.into()),
            bound_chat_id: Some(HOME.into()),
            surface: Some(ChatSurface::Bot),
            schedule_sink: Some(Arc::new(move |r| receipts.lock().unwrap().push(r))),
            schedule_context: Some(schedules::ScheduleContext {
                model_profile_id: "fixture".into(),
                thinking_level: "medium".into(),
                run_options: Default::default(),
                use_memory: true,
                update_memory: true,
            }),
            ..Default::default()
        });
    }

    fn next(&mut self, content: &str) {
        let store = &self.executor.state.store;
        let old = store.get_chat(HOME).unwrap().unwrap();
        let mut updated = old.clone();
        let mut reply = chat_message("reply-1", ChatRole::Assistant, "Waiting for your review.");
        reply.schedule_receipts = std::mem::take(&mut *self.receipts.lock().unwrap());
        reply.offers = std::mem::take(&mut *self.executor.capture.offers.lock().unwrap());
        // Give the user message a strictly later time even on a coarse clock.
        reply.created_at_ms = now_ms().max(old.updated_at_ms);
        updated.updated_at_ms = reply.created_at_ms;
        updated.messages.push(reply);
        store.replace_chat_with(&old, &updated, |_| Ok(())).unwrap();
        self.start("user-2", "reply-2", content, updated.updated_at_ms + 1);
    }

    async fn call(&self, name: &str, args: Value) -> Result<Value, BrokerError> {
        let method = serde_json::from_value(json!(name))
            .unwrap_or_else(|_| panic!("missing tool method {name}"));
        self.executor.execute(&self.policy, method, args).await
    }

    async fn list(&self) -> Vec<Value> {
        let list = self.call("attention_list", json!({})).await.unwrap();
        let items = list["items"].as_array().expect("attention items");
        assert_eq!(list["count"], items.len());
        assert!(list["current_time"].is_string());
        assert!(list["local_timezone"].is_string());
        items.clone()
    }

    async fn item(&self, kind: &str) -> Value {
        self.list()
            .await
            .into_iter()
            .find(|i| i["kind"] == kind)
            .unwrap_or_else(|| panic!("missing open {kind}"))
    }

    async fn proposal(&self, preset: Option<&str>) -> Task {
        let mut args = json!({"request_key":"check", "title":"Weekly check", "session_mode":"fresh","status":"proposed"});
        if let Some(preset) = preset {
            args["preset"] = json!(preset);
        } else {
            args["prompt"] = json!("Summarize recent changes.");
            args["schedule"] =
                json!({"kind":"weekly", "days":[1], "hour":9, "minute":0, "timezone":"UTC"});
        }
        let saved = self.call("schedule_create", args).await.unwrap();
        self.task(saved["task_id"].as_str().unwrap())
    }

    fn task(&self, id: &str) -> Task {
        service::get(&self.executor.state, OWNER, id).unwrap()
    }
}

fn select(item: &Value) -> Value {
    let mut args = json!({"kind":item["kind"], "item_id":item["item_id"]});
    if let Some(revision) = item.get("expected_revision") {
        args["expected_revision"] = revision.clone();
    }
    if let Some(pin) = item.get("trigger") {
        args["version"] = pin["version"].clone();
        args["sha256"] = pin["sha256"].clone();
    }
    args
}

#[tokio::test]
async fn a_second_bot_reply_can_edit_then_activate_the_first_proposal() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let task = turn.proposal(None).await;
    turn.next("Move it to 8am UTC every day and turn it on.");
    let item = turn.item("proposal").await;
    assert_eq!(item["proposed_in_this_turn"], false);
    assert_eq!(item["expected_revision"], task.revision);
    let schedule = json!({"kind":"daily","hour":8,"minute":0,"timezone":"UTC"});
    let edit = turn.call("schedule_update", json!({
        "task_id":task.id, "expected_revision":item["expected_revision"], "schedule":schedule
    })).await.unwrap();
    assert_eq!(edit["task_id"], task.id);
    let mut args = select(&item);
    args["expected_revision"] = edit["revision"].clone();
    turn.call("attention_resolve", args).await.unwrap();
    let active = turn.task(&task.id);
    assert_eq!(active.status, TaskStatus::Active);
    assert!(!active.awaiting_confirmation);
    assert_eq!(serde_json::to_value(active.schedule).unwrap(), schedule);
    assert!(
        matches!(turn.receipts.lock().unwrap().last(), Some(ScheduleReceipt::Task(r)) if r.task_id == task.id && r.status == TaskStatus::Active && !r.awaiting_confirmation)
    );
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn a_current_reply_proposal_is_visible_but_cannot_self_approve() {
    let temp = tempfile::tempdir().unwrap();
    let turn = Turn::begin(&temp);
    let task = turn.proposal(None).await;
    let item = turn.item("proposal").await;
    assert_eq!(item["proposed_in_this_turn"], true);
    let error = turn
        .call("attention_resolve", select(&item))
        .await
        .unwrap_err();
    assert_eq!(error_body(&error)["next"], "Leave the proposal paused for the user to review on its card; do not retry attention_resolve in this reply.");
    let saved = turn.task(&task.id);
    assert_eq!(saved.status, TaskStatus::Paused);
    assert!(saved.awaiting_confirmation);
    assert_eq!(saved.revision, task.revision);
}

#[tokio::test]
async fn card_approval_wins_against_both_stale_tool_actions() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let task = turn.proposal(None).await;
    turn.next("Turn the proposal on.");
    let item = turn.item("proposal").await;
    let winner = service::confirm(&turn.executor.state, OWNER, &task.id, task.revision).unwrap();
    for tool in ["attention_resolve", "attention_dismiss"] {
        let error = turn.call(tool, select(&item)).await.unwrap_err();
        assert_eq!(error_body(&error)["next"], CONFLICT_NEXT);
    }
    assert_eq!(turn.task(&task.id).revision, winner.revision);
    assert_eq!(turn.task(&task.id).status, TaskStatus::Active);
    assert_eq!(service::list(&turn.executor.state, OWNER).unwrap().len(), 1);
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn declining_a_replacement_preserves_the_runnable_original() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let task = turn.proposal(None).await;
    let live = service::confirm(&turn.executor.state, OWNER, &task.id, task.revision).unwrap();
    let edit = turn
        .call(
            "schedule_update",
            json!({"task_id":task.id,
        "expected_revision":live.revision, "schedule":{"kind":"interval","every_minutes":30}}),
        )
        .await
        .unwrap();
    assert_ne!(edit["task_id"], task.id);
    turn.next("Cancel that change. Just check once now.");
    let item = turn.item("proposal").await;
    assert_eq!(item["replaces_task_id"], task.id);
    turn.call("attention_dismiss", select(&item)).await.unwrap();
    assert!(service::find(
        &turn.executor.state,
        OWNER,
        edit["task_id"].as_str().unwrap()
    )
    .unwrap()
    .is_none());
    assert_eq!(turn.task(&task.id).revision, live.revision);
    assert_eq!(turn.task(&task.id).status, TaskStatus::Active);
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn a_learning_edit_narrows_in_place_and_needs_both_grants_to_activate() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let created = turn
        .call(
            "learning_program_save",
            schedules::tests::learning_program(true),
        )
        .await
        .unwrap();
    turn.next("Make it light and keep web off, then enable it.");
    let item = turn.item("proposal").await;
    let id = created["task_id"].as_str().unwrap();
    let edit = turn
        .call(
            "schedule_update",
            json!({
                "task_id":id, "expected_revision":item["expected_revision"], "depth":"light",
                "scope":{"connections":"all_enabled","web":false}
            }),
        )
        .await
        .unwrap();
    assert_eq!(edit["task_id"], id);
    let edited = turn.task(id);
    assert!(edited.awaiting_confirmation);
    let program = edited.program.as_ref().unwrap();
    assert_eq!(json!(program.depth), "light");
    assert!(!program.scope.web);
    let mut args = select(&item);
    args["expected_revision"] = json!(edited.revision);
    for (read, save) in [(false, true), (true, false)] {
        turn.policy.use_memory = read;
        turn.policy.propose_memory_updates = save;
        assert!(turn.call("attention_resolve", args.clone()).await.is_err());
        assert_eq!(turn.task(id).revision, edited.revision);
    }
    turn.policy.use_memory = true;
    turn.policy.propose_memory_updates = true;
    turn.call("attention_resolve", args).await.unwrap();
    assert_eq!(turn.task(id).status, TaskStatus::Active);
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn legacy_briefing_replacements_can_be_resolved_or_dismissed_without_memory() {
    use crate::scheduled_tasks::types::{Schedule, TaskDraft, TaskKind, TaskTarget};

    for resolve in [false, true] {
        let id = "briefing-loupist-a";
        let temp = tempfile::tempdir().unwrap();
        let mut turn = Turn::begin(&temp);
        let original = turn
            .executor
            .state
            .store
            .scheduled_task_create_kind(
                OWNER,
                id,
                TaskDraft {
                    title: "Briefings".into(),
                    prompt: "Read saved research".into(),
                    schedule: Schedule::Daily {
                        hour: 9,
                        minute: 0,
                        timezone: "UTC".into(),
                    },
                    target: TaskTarget::Dedicated,
                    model_profile_id: "fixture".into(),
                    thinking_level: "medium".into(),
                    run_options: Default::default(),
                    use_memory: true,
                    update_memory: true,
                    status: TaskStatus::Paused,
                },
                TaskKind::Briefing,
                1,
            )
            .unwrap();
        let proposal = turn
            .call(
                "schedule_update",
                json!({
                    "task_id":id, "expected_revision":original.revision,
                    "prompt":"Read dated filings.",
                }),
            )
            .await
            .unwrap();
        let proposal_id = proposal["task_id"].as_str().unwrap();
        let pending = turn.task(proposal_id);
        assert_eq!(pending.kind, TaskKind::Custom);
        assert_eq!(pending.replaces.as_ref().unwrap().id, id);
        turn.next("Turn this briefing on.");
        let item = turn.item("proposal").await;
        assert_eq!(item["item_id"], proposal_id);

        turn.policy.use_memory = false;
        turn.policy.propose_memory_updates = false;
        if resolve {
            turn.call("attention_resolve", select(&item)).await.unwrap();
            assert_eq!(turn.task(id).status, TaskStatus::Active);
            assert_eq!(turn.task(id).prompt, "Read dated filings.");
        } else {
            turn.call("attention_dismiss", select(&item)).await.unwrap();
            assert_eq!(turn.task(id).revision, original.revision);
            assert_eq!(turn.task(id).status, TaskStatus::Paused);
        }
        assert!(service::find(&turn.executor.state, OWNER, proposal_id)
            .unwrap()
            .is_none());
    }
}

#[tokio::test]
async fn replacement_approval_checks_the_original_revision_as_well_as_the_proposal() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let task = turn.proposal(None).await;
    let live = service::confirm(&turn.executor.state, OWNER, &task.id, task.revision).unwrap();
    turn.call(
        "schedule_update",
        json!({"task_id":task.id,
        "expected_revision":live.revision, "schedule":{"kind":"interval","every_minutes":30}}),
    )
    .await
    .unwrap();
    turn.next("Apply the cadence change.");
    let item = turn.item("proposal").await;
    let paused = service::set_status(
        &turn.executor.state,
        OWNER,
        &task.id,
        live.revision,
        TaskStatus::Paused,
    )
    .unwrap();
    let error = turn
        .call("attention_resolve", select(&item))
        .await
        .unwrap_err();
    assert_eq!(error_body(&error)["next"], CONFLICT_NEXT);
    let after = turn.task(&task.id);
    assert_eq!(after.revision, paused.revision);
    assert_eq!(after.status, TaskStatus::Paused);
    assert_eq!(after.schedule, live.schedule);
}

async fn reviewed_check(turn: &Turn) -> Task {
    let mut task = turn.proposal(Some("price-move")).await;
    let revision = task.revision;
    let check = task.trigger.as_mut().unwrap();
    let mut review = crate::scheduled_tasks::trigger::reviewed_fixture();
    review.today_reading = "PRIVATE OUTSIDE READING".into();
    check.proposal_test = Some(review);
    check.reads_per_check = 1;
    turn.executor
        .state
        .store
        .scheduled_task_write(task, revision, now_ms())
        .unwrap()
}

#[tokio::test]
async fn a_cadence_edit_preserves_review_and_approval_requires_the_listed_pin() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let task = reviewed_check(&turn).await;
    turn.next("Move the check to 8am and turn it on.");
    let item = turn.item("trigger_proposal").await;
    assert!(!item.to_string().contains("PRIVATE OUTSIDE READING"));
    assert_eq!(item["trigger"]["dry_run_ready"], true);
    let script = &task.trigger.as_ref().unwrap().script;
    assert_eq!(item["trigger"]["sha256"], script.sha256);
    assert_eq!(item["trigger"]["version"], script.version);
    let edit = turn.call("schedule_update", json!({"task_id":task.id,
        "expected_revision":task.revision, "schedule":{"kind":"daily","hour":8,"minute":0,"timezone":"UTC"}})).await.unwrap();
    let edited = turn.task(&task.id);
    assert_eq!(
        edited.trigger.as_ref().unwrap().proposal_test,
        task.trigger.as_ref().unwrap().proposal_test
    );
    let mut args = select(&item);
    args["expected_revision"] = edit["revision"].clone();
    for (field, invalid) in [
        ("version", json!(script.version + 1)),
        ("sha256", json!("0".repeat(64))),
    ] {
        let mut wrong = args.clone();
        wrong[field] = invalid;
        assert!(
            turn.call("attention_resolve", wrong).await.is_err(),
            "{field}"
        );
        assert_eq!(turn.task(&task.id).revision, edited.revision);
    }
    turn.call("attention_resolve", args).await.unwrap();
    let approved = turn.task(&task.id);
    assert_eq!(approved.status, TaskStatus::Active);
    assert_eq!(
        approved.trigger.unwrap().approved.unwrap().sha256,
        script.sha256
    );
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn new_pending_code_on_an_old_task_cannot_self_approve_and_dismiss_keeps_the_approved_pin() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let task = reviewed_check(&turn).await;
    let script = &task.trigger.as_ref().unwrap().script;
    let active = crate::commands::triggers::approve(
        &turn.executor.state,
        OWNER,
        &task.id,
        task.revision,
        script.version,
        &script.sha256,
    )
    .unwrap();
    turn.next("Review the pending update.");
    // Same script pin with a different configuration is also an authority change.
    // Deserialize stored JSON so this exercises the additive field on both schemas.
    let mut proposed = active.clone();
    let trigger = proposed.trigger.as_mut().unwrap();
    let mut configuration = trigger.configuration();
    configuration.args.insert("band_percent".into(), json!(25));
    trigger.pending = Some(
        serde_json::from_value(json!({
            "version":script.version, "sha256":script.sha256, "proposed_in_message_id":"reply-2",
            "test":trigger.proposal_test, "configuration":configuration
        }))
        .unwrap(),
    );
    trigger.state = TriggerPhase::UpdateProposed;
    let update = turn
        .executor
        .state
        .store
        .scheduled_task_write(proposed, active.revision, now_ms())
        .unwrap();
    let item = turn.item("trigger_update").await;
    assert_eq!(item["proposed_in_this_turn"], true);
    let error = turn
        .call("attention_resolve", select(&item))
        .await
        .unwrap_err();
    assert_eq!(error_body(&error)["next"], "Leave the proposal paused for the user to review on its card; do not retry attention_resolve in this reply.");
    assert_eq!(turn.task(&task.id).revision, update.revision);
    turn.call(
        "attention_dismiss",
        json!({"kind":item["kind"],"item_id":item["item_id"],
        "expected_revision":item["expected_revision"]}),
    )
    .await
    .unwrap();
    let after = turn.task(&task.id);
    assert_eq!(after.status, TaskStatus::Active);
    let check = after.trigger.unwrap();
    assert!(check.pending.is_none());
    assert_eq!(check.state, TriggerPhase::On);
    assert_eq!(check.approved, active.trigger.as_ref().unwrap().approved);
    assert_eq!(check.args, active.trigger.as_ref().unwrap().args);
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn dismissing_forwarded_questions_settles_both_prefixes_and_prevents_requeue() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let queued_at = now_ms();
    let ids = ["bot-learning-bb5ef52c939d46ad96b2b92463ba8d28", HANDOFF];
    for id in ids {
        schedules::tests::queue_learning_handoff(&turn.executor, id, queued_at);
    }
    turn.next("No standing work. Clear both requests.");
    let listed = turn.list().await;
    assert_eq!(listed.len(), ids.len());
    for item in listed {
        assert_eq!(item["kind"], "handoff_question");
        let args = select(&item);
        turn.call("attention_dismiss", args.clone()).await.unwrap();
        let race = turn.call("attention_dismiss", args).await.unwrap_err();
        assert_eq!(error_body(&race)["next"], CONFLICT_NEXT);
    }
    for id in ids {
        schedules::tests::queue_learning_handoff(&turn.executor, id, queued_at);
    }
    let outcomes = questions::resolutions(&turn.executor.state, OWNER, &ids).unwrap();
    for id in ids {
        assert_eq!(outcomes[id].outcome, HandoffOutcome::Declined);
        assert!(outcomes[id].task_id.is_none());
    }
    assert!(questions::pending(&turn.executor.state, OWNER)
        .unwrap()
        .is_empty());
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn dismissing_an_offer_and_an_ask_persists_closure_and_rejects_a_late_answer() {
    use crate::scheduled_tasks::types::WatchPreset;

    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let state = turn.executor.state.clone();
    let asset = state
        .store
        .seed_followed_listing(OWNER, "AAA", "US", Some("Alpha"))
        .unwrap();
    let offer = cards::prepare_offer(
        &state,
        OWNER,
        cards::OfferInput {
            preset: WatchPreset::FilingsAndResults,
            asset_id: asset.asset_id,
            results_date: None,
            reason: "Follow new filings".into(),
        },
    )
    .unwrap();
    let ask = cards::prepare_ask(cards::AskInput {
        question: "Which market should I follow?".into(),
        options: vec!["Domestic".into(), "International".into()],
        recommended: 0,
    })
    .unwrap();
    cards::place(&state, OWNER, vec![offer.clone()], Some(ask.clone())).unwrap();
    turn.next("Dismiss both cards.");
    for kind in ["offer", "ask"] {
        let item = turn.item(kind).await;
        turn.call("attention_dismiss", select(&item)).await.unwrap();
    }
    let chat = state.store.get_chat(HOME).unwrap().unwrap();
    let stored = chat
        .messages
        .iter()
        .find(|m| m.ask.as_ref().is_some_and(|a| a.id == ask.id))
        .unwrap();
    assert!(stored
        .offers
        .iter()
        .any(|o| o.id == offer.id && o.dismissed && o.task_id.is_none()));
    let dismissed = stored.ask.as_ref().unwrap();
    assert_eq!(json!(dismissed)["dismissed"], true);
    assert!(dismissed.choice.is_none());
    assert!(!dismissed.open(now_ms()));
    assert!(
        cards::answer(&state, OWNER, &ask.id, 0).is_err(),
        "a stale open card cannot answer a dismissed ask"
    );
    assert!(service::list(&state, OWNER).unwrap().is_empty());
    assert!(turn.list().await.is_empty());
}

#[tokio::test]
async fn accepting_an_offer_preserves_the_preset_and_its_separate_check_review() {
    for preset in ["thesis-lines", "fact-changes"] {
        let temp = tempfile::tempdir().unwrap();
        let mut turn = Turn::begin(&temp);
        schedules::tests::configure_preset_model(&turn.executor);
        let state = turn.executor.state.clone();
        let asset = state
            .store
            .seed_followed_listing(OWNER, "AAA", "US", Some("Alpha"))
            .unwrap();
        let offer = turn
            .call(
                "bot_offer",
                json!({"preset":preset, "asset_id":asset.asset_id,
            "reason":"Follow up on Alpha."}),
            )
            .await
            .unwrap();
        turn.next("Accept that offer.");
        let item = turn.item("offer").await;
        turn.call("attention_resolve", select(&item)).await.unwrap();

        let home = state.store.get_chat(HOME).unwrap().unwrap();
        let accepted = home
            .messages
            .iter()
            .flat_map(|m| &m.offers)
            .find(|o| o.id == offer["id"])
            .unwrap();
        let id = accepted
            .task_id
            .as_deref()
            .expect("accepted offer links its task");
        let task = turn.task(id);
        assert_eq!(json!(task.watch.preset), preset);
        assert!(
            matches!(turn.receipts.lock().unwrap().last(), Some(ScheduleReceipt::Task(r)) if r.task_id == id)
        );
        assert_eq!(service::list(&state, OWNER).unwrap().len(), 1);
        if preset == "fact-changes" {
            assert_eq!(task.status, TaskStatus::Paused);
            assert!(task.awaiting_confirmation);
            let next = turn.item("trigger_proposal").await;
            assert_eq!(next["proposed_in_this_turn"], true);
            assert!(turn.call("attention_resolve", select(&next)).await.is_err());
            assert_eq!(turn.task(id).revision, task.revision);
        } else {
            assert_eq!(task.status, TaskStatus::Active);
            assert!(!task.awaiting_confirmation);
            assert!(turn.list().await.is_empty());
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn trigger_save_rebinds_both_an_unapproved_check_and_a_pending_update_to_its_writer() {
    let _worker = crate::python_run::PYTHON_WORKER_TEST_LOCK.lock().await;
    for approve_first in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let mut turn = Turn::begin(&temp);
        let task = reviewed_check(&turn).await;
        let old = task.trigger.as_ref().unwrap().script.clone();
        if approve_first {
            crate::commands::triggers::approve(
                &turn.executor.state,
                OWNER,
                &task.id,
                task.revision,
                old.version,
                &old.sha256,
            )
            .unwrap();
        }
        turn.next("Review a revised check.");
        // Confirm this is a clean direct Bot profile before running the WASI review.
        turn.list().await;
        let version = turn
            .call(
                "script_save",
                json!({
                    "name":old.name, "summary":"Check the date",
                    "code":"import loupist\nloupist.result(False, 'No change', loupist.now[:10])"
                }),
            )
            .await
            .unwrap();
        let pin = format!("{}@{}", old.name, version["version"]);
        turn.call(
            "trigger_save",
            json!({"task_id":task.id,"script":pin,
            "terms":"Check the date", "prompt":"Report a changed date."}),
        )
        .await
        .unwrap();
        let changed = turn.task(&task.id);
        let kind = if approve_first {
            "trigger_update"
        } else {
            "trigger_proposal"
        };
        let item = turn.item(kind).await;
        assert_eq!(item["trigger"]["sha256"], version["sha256"]);
        assert_eq!(item["proposed_in_this_turn"], true);
        let error = turn
            .call("attention_resolve", select(&item))
            .await
            .unwrap_err();
        assert_eq!(error_body(&error)["next"], "Leave the proposal paused for the user to review on its card; do not retry attention_resolve in this reply.");
        assert_eq!(turn.task(&task.id).revision, changed.revision);
        if approve_first {
            assert_eq!(
                changed.trigger.unwrap().approved.unwrap().sha256,
                old.sha256
            );
        } else {
            assert!(changed.awaiting_confirmation);
            assert_eq!(changed.status, TaskStatus::Paused);
        }
    }
}

#[tokio::test]
async fn ordinary_handoff_draft_and_decline_have_one_durable_winner_in_either_order() {
    for draft_first in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let mut turn = Turn::begin(&temp);
        schedules::tests::queue_learning_handoff(&turn.executor, HANDOFF, now_ms());
        turn.next(if draft_first {
            "Draft the weekly check."
        } else {
            "Cancel the weekly check."
        });
        let queued = turn.item("handoff_question").await;
        let draft = json!({
            "request_key":"shipment", "handoff_id":HANDOFF, "title":"Shipment check",
            "prompt":"Summarize shipment changes.", "status":"proposed", "session_mode":"fresh",
            "schedule":{"kind":"weekly","days":[1],"hour":9,"minute":0,"timezone":"UTC"}
        });
        if draft_first {
            let saved = turn.call("schedule_create", draft).await.unwrap();
            let error = turn
                .call("attention_dismiss", select(&queued))
                .await
                .unwrap_err();
            assert_eq!(error_body(&error)["next"], CONFLICT_NEXT);
            let outcomes = questions::resolutions(&turn.executor.state, OWNER, &[HANDOFF]).unwrap();
            let winner = &outcomes[HANDOFF];
            assert_eq!(winner.outcome, HandoffOutcome::Proposed);
            assert_eq!(winner.task_id.as_deref(), saved["task_id"].as_str());
            let live = turn.task(winner.task_id.as_deref().unwrap());
            assert!(live.awaiting_confirmation);
            assert_eq!(live.status, TaskStatus::Paused);
            let remaining = turn.list().await;
            assert_eq!(remaining.len(), 1);
            assert_eq!(remaining[0]["kind"], "proposal");
        } else {
            turn.call("attention_dismiss", select(&queued))
                .await
                .unwrap();
            assert!(turn.call("schedule_create", draft).await.is_err());
            let outcomes = questions::resolutions(&turn.executor.state, OWNER, &[HANDOFF]).unwrap();
            assert_eq!(outcomes[HANDOFF].outcome, HandoffOutcome::Declined);
            assert!(outcomes[HANDOFF].task_id.is_none());
            assert!(service::list(&turn.executor.state, OWNER)
                .unwrap()
                .is_empty());
            assert!(turn.list().await.is_empty());
        }
        assert!(questions::pending(&turn.executor.state, OWNER)
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn paused_task_approval_requires_a_current_failure_and_redacts_its_diagnostic() {
    let temp = tempfile::tempdir().unwrap();
    let mut turn = Turn::begin(&temp);
    let proposed = turn.proposal(None).await;
    let state = turn.executor.state.clone();
    let active = service::confirm(&state, OWNER, &proposed.id, proposed.revision).unwrap();
    let mut paused = service::set_status(
        &state,
        OWNER,
        &active.id,
        active.revision,
        TaskStatus::Paused,
    )
    .unwrap();
    paused.last_error = Some("PRIVATE PROVIDER DIAGNOSTIC".into());
    let revision = paused.revision;
    let failed = state
        .store
        .scheduled_task_write(paused, revision, now_ms())
        .unwrap();
    turn.next("Resume the failed task.");
    let item = turn.item("task_paused").await;
    assert!(!item.to_string().contains("PRIVATE PROVIDER DIAGNOSTIC"));
    assert_eq!(item["expected_revision"], failed.revision);
    turn.call("attention_resolve", select(&item)).await.unwrap();
    let resumed = turn.task(&active.id);
    assert_eq!(resumed.status, TaskStatus::Active);

    let mut paused = service::set_status(
        &state,
        OWNER,
        &active.id,
        resumed.revision,
        TaskStatus::Paused,
    )
    .unwrap();
    paused.last_error = None;
    let revision = paused.revision;
    let manually_paused = state
        .store
        .scheduled_task_write(paused, revision, now_ms())
        .unwrap();
    assert!(turn.list().await.is_empty());
    // A model can guess the new revision. An exact CAS on a user's manually
    // paused task is insufficient authority to resume it.
    let mut forged = select(&item);
    forged["expected_revision"] = json!(manually_paused.revision);
    assert!(turn.call("attention_resolve", forged).await.is_err());
    assert_eq!(turn.task(&active.id).revision, manually_paused.revision);
    assert_eq!(turn.task(&active.id).status, TaskStatus::Paused);
}
