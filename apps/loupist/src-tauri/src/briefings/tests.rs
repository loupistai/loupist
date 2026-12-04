use super::*;
use crate::{
    app::AppState,
    commands::scheduled_tasks::{from_preset, FromPresetRequest},
    scheduled_tasks::{service, types::*},
};
#[test]
fn summary_is_first_prose_paragraph_without_markdown() {
    assert_eq!(
        summary(
            "# Heading\n\n**Revenue** grew [today](https://example.org).\nNext line.\n\nSecond."
        ),
        "Revenue grew today. Next line."
    );
    assert_eq!(summary(&"한".repeat(400)).chars().count(), 280);
    // A paragraph that is only a bold label, such as a dateline, is a heading
    // in disguise; the summary starts at the prose after it.
    assert_eq!(
        summary("# Title\n**조사 기준일: 2026년 11월 6일**\n\n**No direct contract** was found."),
        "No direct contract was found."
    );
    assert_eq!(summary("**Only a label**"), "Only a label");
}
#[test]
fn summary_skips_tables_and_loose_lists_and_preserves_first_prose() {
    assert_eq!(
        summary("# Heading\n\n| Quarter | Sales |\n| --- | --- |\n| Q3 | 42 |\n\n- List item\n\n  Another list paragraph\n\n첫 *문장*입니다.\n\nLater."),
        "첫 문장입니다."
    );
    assert_eq!(
        summary("| Quarter | Sales |\n| --- | --- |\n| Q3 | 42 |"),
        ""
    );
    assert_eq!(
        summary(
            "First paragraph.

Later."
        ),
        "First paragraph."
    );
}

#[test]
fn unattended_native_tools_are_denied() {
    for name in [
        "read",
        "write",
        "edit",
        "find",
        "grep",
        "ls",
        "schedule_create",
        "principle_save",
        "loupist_setup",
        "ask_user",
        "interface_labels",
        "capability_list",
        "skills_list",
        "skills_read",
    ] {
        assert!(!policy::allowed_name(name), "{name}");
    }
    for name in [
        "world_read",
        "source_save",
        "web_search",
        "lens_file",
        "run_python",
        "capability_load",
    ] {
        assert!(policy::allowed_name(name), "{name}");
    }
}

fn state_fixture() -> (tempfile::TempDir, AppState, String) {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir_all(workspace.join(".loupist")).unwrap();
    let workspace = workspace.canonicalize().unwrap();
    let bound = crate::fs::loupist_root::BoundLoupistRoot::open_unbound(workspace.clone()).unwrap();
    let mut state = AppState::for_test(root.path().join("app"));
    // Schedule admission checks the runtime configuration without starting Pi.
    let path = root.path().to_path_buf();
    std::sync::Arc::make_mut(&mut state.artifacts).pi = Some(crate::app::PiArtifacts {
        executable: path.clone(),
        runtime_dir: path.clone(),
        extension: path.clone(),
        provider_extension: path.clone(),
        system_prompt: path,
        provider: String::new(),
        model: String::new(),
        thinking_level: String::new(),
        run_options: Default::default(),
        provider_credential: None,
    });
    connect_fixture_accounts(&state, &["openai"]);
    let loupist = crate::domain::LoupistProfile {
        workspace_root: workspace.to_string_lossy().into_owned(),
        root_filesystem_identity: bound.identity(),
        ..crate::test_fixtures::loupist_profile("loupist-brief")
    };
    state.store.create_loupist(&loupist).unwrap();
    crate::knowledge::KnowledgeStore::for_loupist(state.store.clone(), &loupist.id).unwrap();
    (root, state, loupist.id)
}

fn connect_fixture_accounts(state: &AppState, providers: &[&str]) {
    let auth = state.artifacts.app_data_dir.join("pi/auth.json");
    crate::fs::artifact_trust::ensure_private_regular_file(&auth).unwrap();
    let accounts: serde_json::Map<_, _> = providers
        .iter()
        .map(|provider| {
            (
                provider.to_string(),
                serde_json::json!({"type":"api_key","key":"fixture"}),
            )
        })
        .collect();
    std::fs::write(auth, serde_json::to_vec(&accounts).unwrap()).unwrap();
}

#[test]
fn tray_actions_focus_select_quit_and_residency_controls_close() {
    use std::cell::RefCell;
    struct Fake(RefCell<Vec<String>>);
    impl desktop::ResidentEffects for Fake {
        fn focus(&self) {
            self.0.borrow_mut().push("focus".into());
        }
        fn select(&self, target: desktop::InboxOpen) {
            self.0
                .borrow_mut()
                .push(format!("select:{}", target.loupist_id));
        }
        fn quit(&self) {
            self.0.borrow_mut().push("quit".into());
        }
        fn hide(&self) {
            self.0.borrow_mut().push("hide".into());
        }
    }
    let fake = Fake(RefCell::new(Vec::new()));
    desktop::tray_action(&fake, "briefing-open");
    desktop::tray_action(&fake, "briefing-loupist:loupist-a");
    desktop::tray_action(&fake, "briefing-quit");
    assert!(!desktop::close_window(&fake, false));
    assert!(desktop::close_window(&fake, true));
    assert_eq!(
        fake.0.borrow().as_slice(),
        ["focus", "focus", "select:loupist-a", "quit", "hide"]
    );
    assert!(!desktop::ResidentSettings::default().keep_running);
}

#[test]
fn morning_summary_preset_keeps_an_unset_model_for_catalog_changes() {
    let (_root, state, loupist) = state_fixture();
    let model = |provider: &str, name: &str| crate::providers::catalog::ConfiguredModel {
        id: format!("{provider}/{name}"),
        name: name.into(),
        provider: provider.into(),
        model: name.into(),
        input: vec!["text".into()],
        reasoning: true,
        context_window: 128_000,
        max_tokens: 32_000,
        thinking_levels: vec!["low".into(), "medium".into(), "high".into()],
        thinking_level_map: std::collections::BTreeMap::new(),
        run_controls: vec![],
    };
    state
        .set_model_catalog(crate::providers::catalog::ModelCatalog {
            models: vec![
                model("anthropic", "claude-fixture"),
                model("openai-codex", "gpt-fixture"),
            ],
        })
        .unwrap();
    connect_fixture_accounts(&state, &["anthropic", "openai-codex"]);
    let task = morning_summary(&state, &loupist);
    assert!(task.model_profile_id.is_empty());
    let first = task.model_selection.unwrap().model.unwrap().id;
    state.set_model_visible(&first, false).unwrap();
    let current = service::get(&state, &loupist, &task.id).unwrap();
    assert_eq!(current.id, task.id);
    assert_eq!(current.revision, task.revision);
    assert!(current.model_profile_id.is_empty());
    let selection = current.model_selection.unwrap();
    assert!(selection.is_default);
    assert_ne!(selection.model.unwrap().id, first);
}

#[test]
fn resuming_a_briefing_or_custom_task_enables_the_automatic_resident_setting() {
    for custom in [false, true] {
        let (_fixture, state, loupist) = state_fixture();
        let root = &state.artifacts.app_data_dir;
        let task = state
            .store
            .scheduled_task_create_kind(
                &loupist,
                "paused-schedule",
                TaskDraft {
                    title: "Morning research".into(),
                    prompt: "Read the latest filings".into(),
                    schedule: Schedule::Daily {
                        hour: 8,
                        minute: 0,
                        timezone: "UTC".into(),
                    },
                    target: TaskTarget::NewChat,
                    model_profile_id: String::new(),
                    thinking_level: String::new(),
                    run_options: Default::default(),
                    use_memory: false,
                    update_memory: false,
                    status: TaskStatus::Paused,
                },
                if custom {
                    TaskKind::Custom
                } else {
                    TaskKind::Briefing
                },
                1,
            )
            .unwrap();
        assert!(!desktop::read_settings(root).unwrap().keep_running);
        service::set_status(
            &state,
            &loupist,
            &task.id,
            task.revision,
            TaskStatus::Active,
        )
        .unwrap();
        assert!(desktop::read_settings(root).unwrap().keep_running);
    }
}

#[tokio::test]
async fn morning_summary_opens_once_as_a_daily_custom_schedule_with_an_empty_scope_guard() {
    let (_root, state, loupist) = state_fixture();
    let task = morning_summary(&state, &loupist);
    let again = morning_summary(&state, &loupist);
    assert_eq!(task, again);
    assert_eq!(task.kind, TaskKind::Custom);
    assert_eq!(task.target, TaskTarget::NewChat);
    assert_eq!(task.status, TaskStatus::Active);
    assert_eq!(task.watch.report, Some(ReportPolicy::EveryRun));
    assert_eq!(task.watch.subjects, Some(Vec::new()));
    assert!(matches!(
        task.schedule,
        Schedule::Daily {
            hour: 8,
            minute: 0,
            ..
        }
    ));
    assert!(task.prompt.contains("summarize what changed overnight"));
    let error = service::run_now(&state, &loupist, &task.id, false)
        .await
        .unwrap_err();
    assert_eq!(error.message, "Nothing left to watch");
    assert!(service::runs(&state, &loupist, &task.id)
        .unwrap()
        .is_empty());
}

#[test]
fn resident_choice_survives_new_schedules() {
    for choice in [None, Some(false), Some(true)] {
        let (_root, state, loupist) = state_fixture();
        let root = &state.artifacts.app_data_dir;
        if let Some(choice) = choice {
            login_item::apply(&state, login_item::Action::MenuBar(choice)).unwrap();
        }
        let task = morning_summary(&state, &loupist);
        assert_eq!(task.kind, TaskKind::Custom);
        assert_eq!(task.status, TaskStatus::Active);
        let settings = desktop::read_settings(root).unwrap();
        assert_eq!(settings.keep_running, choice.unwrap_or(true));
        assert_eq!(settings.keep_running_choice, choice);
    }
}

fn morning_summary(state: &AppState, loupist_id: &str) -> Task {
    from_preset(
        FromPresetRequest {
            loupist_id: loupist_id.into(),
            preset: WatchPreset::MorningSummary,
            subjects: None,
            params: None,
        },
        state,
    )
    .unwrap()
}

#[test]
fn old_resident_values_load_and_remain_the_users_choice() {
    for keep_running in [false, true] {
        let (_root, state, _loupist) = state_fixture();
        let root = &state.artifacts.app_data_dir;
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(
            root.join("briefings-settings.json"),
            serde_json::to_vec(&serde_json::json!({
                "keepRunning": keep_running, "notificationPermissionAsked": false,
            }))
            .unwrap(),
        )
        .unwrap();
        let loaded = desktop::read_settings(root).unwrap();
        assert_eq!(loaded.keep_running, keep_running);
        assert_eq!(loaded.keep_running_choice, Some(keep_running));
        desktop::enable(&state).unwrap();
        let reopened = desktop::read_settings(root).unwrap();
        assert_eq!(reopened.keep_running, keep_running);
        assert_eq!(reopened.keep_running_choice, Some(keep_running));
    }
}

#[test]
fn research_titles_and_delivered_summaries_mark_omitted_text() {
    assert_eq!(
        crate::commands::fallback_chat_title(
            "Use only the retained QA Field Notes source about Deere"
        ),
        "Use only the retained QA Field Notes…"
    );
    let first = "research ".repeat(30);
    assert_eq!(
        summary(&format!("{first}income statement")),
        format!("{}income…", first)
    );
}
