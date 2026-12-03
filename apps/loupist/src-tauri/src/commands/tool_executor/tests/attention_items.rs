use super::*;
use crate::chat::{cards, home, surface::ChatSurface};

fn post_ask(state: &AppState, owner: &str) -> String {
    let mut ask = cards::prepare_ask(cards::AskInput {
        question: "Which period?".into(),
        options: vec!["Week".into(), "Month".into()],
        recommended: 0,
    })
    .unwrap();
    ask.created_at_ms -= 60_000;
    let id = ask.id.clone();
    cards::place(state, owner, vec![], Some(ask)).unwrap();
    id
}

fn direct_turn(state: &AppState, owner: &str) -> (AppToolExecutor, ToolPolicy) {
    let previous = home::ensure_home_thread(state, owner).unwrap();
    let mut current = previous.clone();
    let mut user = chat_message("request", ChatRole::User, "Use the second choice.");
    user.created_at_ms = now_ms();
    current.messages.push(user);
    current.updated_at_ms = previous.updated_at_ms + 1;
    state.store.replace_chat(&previous, &current).unwrap();
    let capture = ToolCapture {
        bound_chat_id: Some(current.id.clone()),
        principle_user_message_id: Some("request".into()),
        surface: Some(ChatSurface::Bot),
        ..ToolCapture::for_chat("answer".into())
    };
    let bot = AppToolExecutor {
        loupist_id: owner.into(),
        ..executor_for(state, Arc::new(capture))
    };
    (
        bot,
        ToolPolicy {
            loupist_id: owner.into(),
            session_id: current.id,
            ..policy(false, false)
        },
    )
}

fn method(name: &str) -> ToolMethod {
    ToolMethod::from_tool_name(name).unwrap_or_else(|| panic!("missing attention tool {name}"))
}

#[tokio::test]
async fn attention_contract_an_ask_arriving_at_the_user_turn_boundary_is_not_prior_consent() {
    for offset in [-1, 0, 1] {
        let dir = tempfile::tempdir().unwrap();
        let state = seeded_state(&dir);
        let owner = "loupist-a";
        let id = post_ask(&state, owner);
        let (bot, policy) = direct_turn(&state, owner);
        let old = home::ensure_home_thread(&state, owner).unwrap();
        let user_time = old.messages.last().unwrap().created_at_ms;
        let mut updated = old.clone();
        let ask = updated
            .messages
            .iter_mut()
            .find_map(|m| m.ask.as_mut())
            .unwrap();
        ask.created_at_ms = user_time + offset;
        updated.updated_at_ms += 1;
        state.store.replace_chat(&old, &updated).unwrap();

        let listed = bot
            .execute(&policy, method("attention_list"), json!({}))
            .await
            .unwrap();
        let item = &listed["items"][0];
        assert_eq!(item["kind"], "ask");
        let result = bot
            .execute(
                &policy,
                method("attention_resolve"),
                json!({
                    "item_id":item["item_id"], "kind":"ask", "choice":1,
                }),
            )
            .await;
        assert_eq!(result.is_ok(), offset < 0, "offset {offset}: {result:?}");
        let saved = home::ensure_home_thread(&state, owner).unwrap();
        let ask = saved.messages.iter().find_map(|m| m.ask.as_ref()).unwrap();
        assert_eq!(ask.id, id);
        assert_eq!(ask.choice, (offset < 0).then_some(1));
    }
}

#[tokio::test]
async fn attention_contract_sidebar_and_bot_read_the_same_forwarded_question_outcome() {
    use crate::scheduled_tasks::{questions, types::HandoffOutcome};

    let dir = tempfile::tempdir().unwrap();
    let state = seeded_state(&dir);
    let (bot, policy) = direct_turn(&state, "loupist-a");
    // Existing queue rows only, including one written by an older build.
    let fresh = "bot-handoff-11111111111111111111111111111111";
    let expired = "bot-handoff-22222222222222222222222222222222";
    let now = now_ms();
    for (id, created) in [(fresh, now - 60_000), (expired, now - cards::CARD_TTL_MS)] {
        schedules::tests::queue_learning_handoff(&bot, id, created);
    }
    let sidebar = async || {
        crate::commands::attention::collect(&state)
            .await
            .unwrap()
            .into_iter()
            .filter(|row| row.loupist_id == "loupist-a" && json!(row.kind) == "handoffQuestion")
            .collect::<Vec<_>>()
    };
    let rows = sidebar().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].record_id, fresh);
    assert_eq!(rows[0].chat_id.as_deref(), Some(policy.session_id.as_str()));
    let list = method("attention_list");
    let before = bot.execute(&policy, list, json!({})).await.unwrap();
    assert_eq!(before["count"], 1);
    assert_eq!(before["items"][0]["kind"], "handoff_question");
    questions::decline(&state, "loupist-a", fresh).unwrap();
    assert!(sidebar().await.is_empty());
    let after = bot.execute(&policy, list, json!({})).await.unwrap();
    assert_eq!(after["count"], 0);
    let status = questions::resolutions(&state, "loupist-a", &[fresh, expired]).unwrap();
    assert_eq!(status[fresh].outcome, HandoffOutcome::Declined);
    assert_eq!(status[expired].outcome, HandoffOutcome::Expired);
}

#[tokio::test]
async fn attention_contract_agent_cannot_select_another_owner_or_a_host_only_kind() {
    let dir = tempfile::tempdir().unwrap();
    let state = seeded_state(&dir);
    seed_loupist(&state, &dir, "loupist-b");
    post_ask(&state, "loupist-a");
    post_ask(&state, "loupist-b");
    let (other_bot, other_policy) = direct_turn(&state, "loupist-b");
    let (bot, policy) = direct_turn(&state, "loupist-a");
    let list = method("attention_list");
    let resolve = method("attention_resolve");
    let waiting = bot.execute(&policy, list, json!({})).await.unwrap();
    assert_eq!(waiting["count"], 1);
    let ours = &waiting["items"][0]["item_id"];
    let other_list = other_bot
        .execute(&other_policy, list, json!({}))
        .await
        .unwrap();
    let theirs = &other_list["items"][0]["item_id"];
    assert_ne!(ours, theirs);
    for args in [
        json!({"item_id":theirs, "kind":"ask","choice":1}),
        json!({"item_id":theirs, "kind":"ask","choice":1,"loupist_id":"loupist-b"}),
        json!({"item_id":ours, "kind":"approval","choice":1}),
        json!({"item_id":ours, "kind":"saved_key_permission","choice":1}),
        json!({"item_id":ours, "kind":"question","choice":1}),
    ] {
        assert!(
            bot.execute(&policy, resolve, args.clone()).await.is_err(),
            "admitted {args}"
        );
    }
    assert_eq!(cards::waiting(&state, "loupist-a").unwrap().len(), 1);
    assert_eq!(cards::waiting(&state, "loupist-b").unwrap().len(), 1);
    bot.execute(
        &policy,
        resolve,
        json!({"item_id":ours,"kind":"ask","choice":1}),
    )
    .await
    .unwrap();
    assert_eq!(
        bot.execute(&policy, list, json!({})).await.unwrap()["count"],
        0
    );
    assert_eq!(cards::waiting(&state, "loupist-b").unwrap().len(), 1);
}

#[tokio::test]
async fn attention_contract_a_card_answer_wins_even_when_the_later_bot_choice_matches() {
    let dir = tempfile::tempdir().unwrap();
    let state = seeded_state(&dir);
    let id = post_ask(&state, "loupist-a");
    let (bot, policy) = direct_turn(&state, "loupist-a");
    let listed = bot
        .execute(&policy, method("attention_list"), json!({}))
        .await
        .unwrap();
    let selected = &listed["items"][0]["item_id"];
    cards::answer(&state, "loupist-a", &id, 0).unwrap();
    for choice in [0, 1] {
        let args = json!({"kind":"ask","item_id":selected,"choice":choice});
        let error = bot
            .execute(&policy, method("attention_resolve"), args)
            .await
            .unwrap_err();
        let wire = crate::broker::error_body(&error);
        assert_eq!(wire["code"], "conflict");
        assert_eq!(wire["next"], "That waiting item already changed. Call attention_list once to read its current state before replying, and do not create a duplicate.");
    }
    let session = home::ensure_home_thread(&state, "loupist-a").unwrap();
    let ask = session
        .messages
        .iter()
        .find_map(|m| m.ask.as_ref())
        .unwrap();
    assert_eq!(ask.choice, Some(0));
}

#[test]
fn attention_contract_stored_dismissed_ask_is_closed_to_sidebar_and_card_clicks() {
    let dir = tempfile::tempdir().unwrap();
    let state = seeded_state(&dir);
    let id = post_ask(&state, "loupist-a");
    let old = home::ensure_home_thread(&state, "loupist-a").unwrap();
    let mut saved = old.clone();
    let ask = saved
        .messages
        .iter_mut()
        .find_map(|m| m.ask.as_mut())
        .unwrap();
    assert!(
        ask.open(now_ms()),
        "old JSON with no dismissal remains actionable"
    );
    let mut wire = serde_json::to_value(&*ask).unwrap();
    wire["dismissed"] = json!(true);
    *ask = serde_json::from_value(wire).unwrap();
    saved.updated_at_ms += 1;
    state.store.replace_chat(&old, &saved).unwrap();
    assert!(cards::waiting(&state, "loupist-a").unwrap().is_empty());
    assert_eq!(
        cards::answer(&state, "loupist-a", &id, 0).unwrap_err().code,
        "conflict"
    );
}
