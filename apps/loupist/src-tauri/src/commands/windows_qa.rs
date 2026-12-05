//! Fixed offline acceptance cases for the installed Windows QA application.
use std::{fs, path::Path, sync::Arc};

use serde_json::json;
use tauri::{ipc::Channel, Manager};

use super::{
    loupist::create_managed_loupist,
    tool_executor::{AppToolExecutor, NativeGate},
    workspace::workspace_workbook_read,
    ChatCreateRequest, LoupistCreateRequest,
};
use crate::{
    agent_harness::native_policy::NativeRoots,
    app::AppState,
    broker::{ToolExecutor, ToolMethod, ToolPolicy},
    python_run::workbook::{WorkbookRead, WorkbookRequest},
};

const CALCULATION: &str = r#"from pathlib import Path
import os
assert "GITHUB_ACTIONS" not in os.environ
assert not Path(".qa-private").exists()
try:
    Path("ungranted.txt").write_text("unexpected")
except OSError:
    pass
else:
    raise AssertionError("workspace root accepted a guest write")
a, b = map(int, Path("quantities.txt").read_text().splitlines())
result = str(a * b)
Path("outputs/result.txt").write_text(result)
print(result)
"#;

pub(crate) async fn check(
    app: &tauri::AppHandle,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let state = app.state::<AppState>();
    let profile = &state.artifacts.app_data_dir;
    if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true")
        || !profile.ends_with(Path::new("profiles").join("com.monarchjuno.loupist.windows-qa"))
    {
        return Err("expected the disposable runner's isolated Windows QA profile".into());
    }
    let loupist = create_managed_loupist(
        &state,
        LoupistCreateRequest {
            name: "Windows workspace QA".into(),
            avatar: None,
            focus: None,
            template: None,
            tone: None,
        },
    )
    .await?;
    let chat = super::records::chat_create(
        ChatCreateRequest {
            loupist_id: loupist.id.clone(),
            title: Some("Offline Windows QA".into()),
        },
        state.clone(),
    )
    .await?;
    let workspace = Path::new(&loupist.workspace_path);
    let absent = profile.join("unused-qa-grant");
    let roots = NativeRoots::new(
        workspace,
        &absent,
        profile,
        &workspace.join(".loupist"),
        &absent,
        &absent,
        None,
    );
    let mut executor = AppToolExecutor::for_host(&state, &loupist.id, Default::default());
    Arc::get_mut(&mut executor.capture)
        .ok_or("expected exclusive QA capture")?
        .native = NativeGate::for_turn(roots);
    let policy = ToolPolicy {
        loupist_id: loupist.id.clone(),
        session_id: chat.id,
        use_memory: false,
        propose_memory_updates: false,
        memory_proposal_budget: 0,
        as_of: None,
        display_currency: None,
    };
    fs::write(workspace.join("quantities.txt"), "6\n7\n")?;
    fs::write(workspace.join(".qa-private"), "synthetic marker")?;
    let calculation = executor
        .execute(&policy, ToolMethod::PythonRun, json!({"code": CALCULATION}))
        .await?;
    let stdout = calculation["stdout"].as_str().unwrap_or("").trim();
    if calculation["status"] != "completed" || stdout != "42" {
        return Err(format!("run_python: {calculation}").into());
    }
    let written = fs::read_to_string(workspace.join("outputs/result.txt"))?;
    if written != stdout || workspace.join("ungranted.txt").try_exists()? {
        return Err("run_python file writeback disagrees with workspace grants".into());
    }
    let interrupted = executor.execute(&policy, ToolMethod::PythonRun, json!({
        "code": "from pathlib import Path\nPath('outputs/before-timeout.txt').write_text('saved')\nwhile True:\n    pass",
        "timeout_seconds": 8
    })).await?;
    executor.host_shutdown().await;
    let before_timeout = fs::read_to_string(workspace.join("outputs/before-timeout.txt"))?;
    if interrupted["status"] != "timed_out" || before_timeout != "saved" {
        return Err(format!("run_python timed writeback: {interrupted}").into());
    }
    let file = "비교.xlsx";
    fs::write(
        workspace.join(file),
        include_bytes!("../python_run/workbook/comparison.xlsx"),
    )?;
    let preview = workspace_workbook_read(
        WorkbookRequest {
            loupist_id: loupist.id,
            path: file.into(),
            sheet_index: Some(1),
        },
        Channel::new(|_| Ok(())),
        state.clone(),
    )
    .await?;
    let WorkbookRead::Ready(preview) = preview else {
        return Err(format!("workspace_workbook_read: {preview:?}").into());
    };
    let sheet = preview
        .selected_sheet
        .and_then(|i| preview.sheets.get(usize::from(i)))
        .map(|s| s.name.as_str());
    let b2 = preview
        .rows
        .get(1)
        .and_then(|row| row.get(1))
        .map(|cell| cell.display.as_str());
    if sheet != Some("Comparison")
        || preview.first_row != Some(1)
        || preview.first_column != Some(1)
        || b2 != Some("12,000")
    {
        return Err("workspace_workbook_read returned an unexpected sheet, range or cell".into());
    }
    fs::write(
        profile.join("windows-workspace-qa.json"),
        serde_json::to_vec_pretty(&json!({
            "run_python": {"stdout": stdout, "outputs/result.txt": written,
                "timeout_status": interrupted["status"], "outputs/before-timeout.txt": before_timeout},
            "workspace_workbook_read": {"sheet": sheet, "B2": b2},
        }))?,
    )?;
    Ok(())
}
