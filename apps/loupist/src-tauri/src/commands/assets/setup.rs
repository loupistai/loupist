//! Direct price reads and a separate queue for delegated setup.
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::json;
use tokio::sync::Semaphore;

use crate::{
    app::{AppState, CommandError, CommandErrorCode},
    commands::{
        chat_runtime::{send_chat, ChatAdmission, ChatEventSink},
        map_store, new_id, now_ms,
        types::{ChatSendRequest, ChatStreamEvent},
    },
    domain::{ChatFailureKind, ChatSession, MemoryPolicy},
    knowledge::assets::saved_read,
    runs::coordinator::RunKind,
    scoped_config::{self, ConfigScope, ResolvedChatConfig},
};

use super::{
    changed, listed, replay, replay_current,
    wire::{AssetRow, PriceReadState},
    with_assets,
};

const PROMPT: &str = include_str!("../../../../agent/prompts/price-setup.md");
const BURST: Duration = Duration::from_secs(3);
const MAX_ASSETS: usize = 20;
const DELEGATED_DEADLINE: Duration = Duration::from_secs(20);
/// Price-setup sessions are host work, so an asset keeps only its latest two:
/// the one that set up (or last tried to set up) its current read, and the one
/// before it to compare against when a read that worked breaks and a new
/// setup fails. Setup runs only for an asset without a working read, so an
/// older session is an attempt that a later one replaced.
const SESSIONS_KEPT_PER_ASSET: usize = 2;

#[derive(Clone)]
pub(crate) struct PriceSetup {
    bursts: Arc<Mutex<BTreeMap<String, Burst>>>,
    pending: Arc<Mutex<BTreeMap<String, BTreeSet<String>>>>,
    background: Arc<Semaphore>,
    interactive: Arc<Semaphore>,
    delegated: Arc<tokio::sync::Mutex<()>>,
}

impl Default for PriceSetup {
    fn default() -> Self {
        Self {
            bursts: Default::default(),
            pending: Default::default(),
            background: Arc::new(Semaphore::new(3)),
            interactive: Arc::new(Semaphore::new(1)),
            delegated: Default::default(),
        }
    }
}

#[derive(Default)]
struct Burst {
    revision: uuid::Uuid,
    assets: BTreeSet<String>,
}

struct PendingSetup {
    setup: PriceSetup,
    loupist: String,
    assets: BTreeSet<String>,
}

impl Drop for PendingSetup {
    fn drop(&mut self) {
        if self.assets.is_empty() {
            return;
        }
        self.release(|asset| !self.assets.contains(asset));
    }
}

impl PendingSetup {
    fn finish(&mut self, asset: &str) {
        if self.assets.remove(asset) {
            self.release(|pending| pending != asset);
        }
    }

    fn release(&self, keep: impl FnMut(&String) -> bool) {
        let mut pending = self.setup.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(assets) = pending.get_mut(&self.loupist) {
            assets.retain(keep);
            if assets.is_empty() {
                pending.remove(&self.loupist);
            }
        }
        drop(pending);
        changed();
    }
}

impl PriceSetup {
    pub(super) fn is_running(&self, loupist: &str, asset: &str) -> bool {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(loupist)
            .is_some_and(|assets| assets.contains(asset))
    }

    pub(super) fn queue(&self, state: &AppState, loupist: &str, asset: &AssetRow) {
        if listed::has_route(asset) {
            let state = state.clone();
            let loupist = loupist.to_owned();
            let ids = BTreeSet::from([asset.asset_id.clone()]);
            tauri::async_runtime::spawn(async move {
                launch_queued(&state, &loupist, &ids).await;
            });
            return;
        }
        let revision = {
            let Ok(mut pending) = self.bursts.lock() else {
                return;
            };
            let burst = pending.entry(loupist.to_owned()).or_default();
            burst.revision = uuid::Uuid::new_v4();
            burst.assets.insert(asset.asset_id.clone());
            burst.revision
        };
        let state = state.clone();
        let loupist = loupist.to_owned();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(BURST).await;
            let assets = {
                let Ok(mut pending) = state.price_setup.bursts.lock() else {
                    return;
                };
                if pending
                    .get(&loupist)
                    .is_none_or(|burst| burst.revision != revision)
                {
                    return;
                }
                pending.remove(&loupist).expect("checked burst").assets
            };
            launch_queued(&state, &loupist, &assets).await;
        });
    }
}

async fn launch_queued(state: &AppState, loupist: &str, ids: &BTreeSet<String>) {
    if let Err(error) = launch(state, loupist, ids, false).await {
        eprintln!("Asset price setup could not start: {}", error.code);
    }
}

pub(super) async fn launch(
    state: &AppState,
    loupist: &str,
    ids: &BTreeSet<String>,
    retry_failed: bool,
) -> Result<(), CommandError> {
    launch_with_read(state, loupist, ids, retry_failed, |call| async move {
        replay(state, loupist, &call, Some(900)).await
    })
    .await
}

async fn launch_with_read<F>(
    state: &AppState,
    loupist: &str,
    ids: &BTreeSet<String>,
    retry_failed: bool,
    read: impl Fn(super::wire::SavedReadCall) -> F,
) -> Result<(), CommandError>
where
    F: std::future::Future<Output = Result<super::ReplayedPrice, PriceReadState>>,
{
    // Only what this Loupist still follows gets a setup.
    let rows = state.store.assets_list(loupist, true).map_err(map_store)?;
    // A page can use a reserved slot even when every background read is busy.
    // Reserve individual assets only after acquiring a slot so the page can
    // claim an asset still waiting in the background queue.
    let mut read_slot = if rows
        .iter()
        .any(|row| ids.contains(&row.asset_id) && listed::has_route(row))
    {
        let slots = if retry_failed {
            &state.price_setup.interactive
        } else {
            &state.price_setup.background
        };
        slots.acquire().await.ok()
    } else {
        None
    };
    let (mut reservation, candidates) = {
        let mut pending = state
            .price_setup
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let in_flight = pending.get(loupist);
        let candidates = with_assets(state, loupist, false, |tx| {
            let mut candidates = Vec::new();
            for row in rows.into_iter().filter(|row| {
                ids.contains(&row.asset_id)
                    && !in_flight.is_some_and(|assets| assets.contains(&row.asset_id))
            }) {
                let status = saved_read::load(tx, loupist, &row.asset_id)?
                    .map_or(PriceReadState::None, |saved| saved.read.state);
                if matches!(status, PriceReadState::None | PriceReadState::Failed) {
                    candidates.push(row.asset_id);
                }
                if candidates.len() >= MAX_ASSETS {
                    break;
                }
            }
            Ok(candidates)
        })?;
        if candidates.is_empty() {
            return Ok(());
        }
        let assets: BTreeSet<_> = candidates.iter().cloned().collect();
        pending
            .entry(loupist.into())
            .or_default()
            .extend(assets.iter().cloned());
        (
            PendingSetup {
                setup: state.price_setup.clone(),
                loupist: loupist.into(),
                assets,
            },
            candidates,
        )
    };
    changed();
    super::admit(state, loupist)?;
    let mut assets = Vec::new();
    for asset_id in candidates {
        let Some(row) = state
            .store
            .asset_by_id(loupist, &asset_id)
            .map_err(map_store)?
            .filter(|row| row.followed_at_ms.is_some())
        else {
            reservation.finish(&asset_id);
            continue;
        };
        let status = with_assets(state, loupist, false, |tx| {
            Ok(saved_read::load(tx, loupist, &asset_id)?
                .map_or(PriceReadState::None, |saved| saved.read.state))
        })?;
        if !matches!(status, PriceReadState::None | PriceReadState::Failed) {
            reservation.finish(&asset_id);
            continue;
        }
        if status == PriceReadState::None && listed::initialize(state, loupist, &row, &read).await?
        {
            reservation.finish(&asset_id);
            continue;
        }
        if retry_failed && status == PriceReadState::Failed {
            // An older saved recipe can still require OpenBB. The explicit
            // retry concerns one asset and must leave the fast slot available.
            drop(read_slot.take());
            replay_current(state, loupist, &row.asset_id, None).await?;
            let read = with_assets(state, loupist, false, |tx| {
                saved_read::load(tx, loupist, &row.asset_id)
            })?;
            if read.is_some_and(|saved| saved.read.state != PriceReadState::Failed) {
                reservation.finish(&asset_id);
                continue;
            }
        }
        assets.push(row);
    }
    drop(read_slot);
    if assets.is_empty() {
        return Ok(());
    }
    let run_id = new_id("price-setup");
    let config = crate::commands::loupist_configuration(state, loupist);
    let mut language = match &config {
        Ok(config) => config.appearance.language.clone(),
        Err(_) => {
            scoped_config::read_scope(&state.artifacts.app_data_dir, None, ConfigScope::Global)
                .map_or_else(
                    |_| "system".into(),
                    |snapshot| snapshot.effective.appearance.language,
                )
        }
    };
    crate::agent_harness::interface::resolve_language(&mut language);
    let execution = match config
        .map_err(|error| (error, SetupFailure::Settings))
        .and_then(|config| setup_execution(state, config.chat))
    {
        Ok(execution) => execution,
        Err((error, failure)) => {
            let report = report_missing_prices(
                state,
                loupist,
                &run_id,
                &assets,
                &language,
                None,
                Some(failure),
            );
            if let Err(error) = report {
                eprintln!(
                    "Asset price setup could not report its result: {}",
                    error.code
                );
            }
            return Err(error);
        }
    };
    let at = now_ms();
    let chat = ChatSession {
        id: new_id("price-setup"),
        loupist_id: loupist.to_owned(),
        pi_session_id: uuid::Uuid::new_v4().to_string(),
        pi_session_cache: None,
        title: "Price setup".into(),
        title_provisional: false,
        memory_policy: MemoryPolicy {
            use_memory: true,
            update_memory: true,
        },
        set_aside_memory: Vec::new(),
        versions: Vec::new(),
        messages: Vec::new(),
        created_at_ms: at,
        updated_at_ms: at,
        bot_memory: Default::default(),
        control_receipts: Default::default(),
    };
    let request = ChatSendRequest {
        plan_provider: None,
        deep_research: None,
        run_id: run_id.clone(),
        loupist_id: loupist.into(),
        thread_id: chat.id.clone(),
        prompt: setup_request(&language, &assets),
        use_memory: true,
        update_memory: true,
        as_of: None,
        model_profile_id: execution.model().id.clone(),
        thinking_level: execution.thinking_level().to_owned(),
        run_options: execution.run_options(),
        mentioned_connection_ids: Vec::new(),
        attachments: Vec::new(),
        pins: Vec::new(),
        selected_artifact: None,
    };
    let state = state.clone();
    let loupist = loupist.to_owned();
    let deadline = tokio::time::Instant::now() + DELEGATED_DEADLINE;
    tauri::async_runtime::spawn(async move {
        let (terminal, settled) = tokio::sync::oneshot::channel();
        let terminal = Mutex::new(Some(terminal));
        let mut sink = ChatEventSink::new(move |event| {
            if matches!(
                event,
                ChatStreamEvent::Completed { .. }
                    | ChatStreamEvent::Aborted { .. }
                    | ChatStreamEvent::Error { .. }
            ) {
                if let Some(terminal) = terminal.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = terminal.send(event);
                }
            }
            Ok(())
        });
        let connect_failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        sink.price_setup_connect_failed = Some(connect_failed.clone());
        let result = tokio::time::timeout_at(deadline, async {
            let _delegated = state.price_setup.delegated.lock().await;
            let mut admission = ChatAdmission::new(&state, &run_id, &loupist, &chat.id)?;
            admission.price_setup = true;
            state.store.create_chat(&chat).map_err(map_store)?;
            send_chat(request, sink, &state, Some(admission)).await?;
            Ok::<_, CommandError>(settled.await)
        })
        .await;
        let (reply, failure) = match result {
            Ok(Ok(event)) => match event {
                Ok(ChatStreamEvent::Completed { final_text, .. }) => (Some(final_text), None),
                Ok(ChatStreamEvent::Error {
                    final_text,
                    placeholder,
                    failure_kind,
                    ..
                }) => (
                    (!placeholder).then_some(final_text),
                    Some(SetupFailure::from_chat(failure_kind)),
                ),
                Ok(ChatStreamEvent::Aborted { .. }) => return,
                _ => (None, Some(SetupFailure::Incomplete)),
            },
            Ok(Err(error)) => {
                eprintln!("Asset price setup failed: {}", error.code);
                (None, Some(SetupFailure::from_command(&error)))
            }
            Err(_) => {
                let _ = state.cancel_run(&run_id, RunKind::Chat).await;
                (None, Some(SetupFailure::TimedOut))
            }
        };
        let failure = if connect_failed.load(std::sync::atomic::Ordering::Relaxed) {
            Some(SetupFailure::MarketData)
        } else {
            failure
        };
        let report = report_missing_prices(
            &state,
            &loupist,
            &run_id,
            &assets,
            &language,
            reply.as_deref(),
            failure,
        );
        drop(reservation);
        if let Err(error) = report {
            eprintln!(
                "Asset price setup could not report its result: {}",
                error.code
            );
        }
        release_sessions(&state, &loupist);
    });
    Ok(())
}

fn setup_execution(
    state: &AppState,
    defaults: ResolvedChatConfig,
) -> Result<crate::app::ResolvedExecution, (CommandError, SetupFailure)> {
    let mut model = defaults.model_profile_id.unwrap_or_default();
    let mut thinking = defaults.thinking_level.unwrap_or_default();
    let mut run_options = defaults.run_options;
    // A Chat default that cannot run gives way to Auto, as in Chat.
    if let Some(auto) =
        crate::providers::auto::stored_fallback(state, &model, &thinking, &run_options)
    {
        (model, thinking, run_options) = (auto.model.id, auto.thinking_level, auto.run_options);
    }
    let execution = state
        .chat_execution(&model, &thinking, &run_options)
        .map_err(|error| {
            let failure = SetupFailure::from_command(&error);
            (error, failure)
        })?;
    match &execution {
        crate::app::ResolvedExecution::Pi(pi) => {
            // A configured model can still be present after its account signs out.
            let credential = state
                .pi_agent_data_dir()
                .and_then(|dir| {
                    crate::providers::catalog::provider_credential_kind(&dir, &pi.model.provider)
                })
                .map_err(|error| (error, SetupFailure::AiAccount))?;
            if credential.is_none() {
                return Err((
                    CommandError::new("signed_out", "Connect an AI account."),
                    SetupFailure::AiAccount,
                ));
            }
        }
        crate::app::ResolvedExecution::AntigravityAcp { .. } => {
            if !crate::commands::provider_runtimes::google::is_connected(state) {
                return Err((
                    CommandError::new("signed_out", "Connect an AI account."),
                    SetupFailure::AiAccount,
                ));
            }
        }
    }
    Ok(execution)
}

/// The setup request: the host's instructions, then one line of JSON naming
/// the assets, which [`request_assets`] reads back.
fn setup_request(language: &str, assets: &[AssetRow]) -> String {
    let assets = assets
        .iter()
        .map(|row| json!({"assetId":row.asset_id,"name":row.name,"reference":row.reference}))
        .collect::<Vec<_>>();
    format!(
        "{PROMPT}\n{}",
        json!({"appLanguage":language,"assets":assets})
    )
}

/// The asset ids a stored setup request names, from its last line.
fn request_assets(request: &str) -> Option<Vec<String>> {
    let (_, line) = request.rsplit_once('\n')?;
    let value = serde_json::from_str::<serde_json::Value>(line).ok()?;
    value
        .get("assets")?
        .as_array()?
        .iter()
        .map(|asset| asset.get("assetId")?.as_str().map(str::to_owned))
        .collect()
}

/// Deletes the price-setup sessions no asset keeps any more, through the same
/// path as the user's Delete: each asset keeps its latest
/// [`SESSIONS_KEPT_PER_ASSET`], and a session the user wrote in (any message
/// after the host's request) always stays. A session with no request at all
/// set nothing up and goes; one whose request cannot be read is left alone. A
/// session that cannot go now (a turn is running in it) waits for the next
/// setup or startup. Returns how many went.
pub(crate) fn release_sessions(state: &AppState, loupist: &str) -> usize {
    let released = match released_sessions(state, loupist) {
        Ok(released) => released,
        Err(_) => {
            eprintln!("Price setup sessions could not be read for release");
            return 0;
        }
    };
    let mut count = 0;
    for thread_id in released {
        // Checked again while the session is held: the user may have written in it.
        let unwritten = |chat: &ChatSession| {
            let requests = chat
                .messages
                .iter()
                .filter(|message| message.role == crate::domain::ChatRole::User);
            if requests.count() > 1 {
                Err(CommandError::conflict("the user wrote in this session"))
            } else {
                Ok(())
            }
        };
        match crate::commands::records::delete_chat_session(state, loupist, &thread_id, unwritten) {
            Ok(()) => count += 1,
            Err(error) => eprintln!("A price setup session was kept for now: {}", error.code),
        }
    }
    count
}

fn released_sessions(state: &AppState, loupist: &str) -> crate::store::StoreResult<Vec<String>> {
    let connection = state.store.lock_loupist(loupist)?;
    let mut statement = connection.prepare(
        "SELECT id,
                (SELECT count(*) FROM json_each(data_json,'$.messages') WHERE json_extract(value,'$.role')='user'),
                (SELECT json_extract(value,'$.content') FROM json_each(data_json,'$.messages')
                 WHERE json_extract(value,'$.role')='user' ORDER BY key LIMIT 1)
         FROM chat_sessions WHERE loupist_id=?1 AND id GLOB 'price-setup-*'
         ORDER BY json_extract(data_json,'$.createdAtMs') DESC, id DESC",
    )?;
    let sessions = statement
        .query_map([loupist], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut kept = BTreeMap::<String, usize>::new();
    let mut released = Vec::new();
    for (id, requests, request) in sessions {
        let Some(request) = request else {
            released.push(id);
            continue;
        };
        let Some(assets) = request_assets(&request) else {
            continue;
        };
        let mut latest = false;
        for asset in assets {
            let count = kept.entry(asset).or_default();
            *count += 1;
            latest |= *count <= SESSIONS_KEPT_PER_ASSET;
        }
        if !latest && requests <= 1 {
            released.push(id);
        }
    }
    Ok(released)
}

#[derive(Clone, Copy)]
enum SetupFailure {
    MarketData,
    AiAccount,
    AiService,
    Settings,
    Storage,
    TimedOut,
    Incomplete,
}

impl SetupFailure {
    fn from_command(error: &CommandError) -> Self {
        match error.code {
            CommandErrorCode::SignedOut | CommandErrorCode::ProviderUnavailable => Self::AiAccount,
            CommandErrorCode::InvalidConfiguration
            | CommandErrorCode::ConfigurationUnavailable
            | CommandErrorCode::InvalidRequest => Self::Settings,
            CommandErrorCode::PiUnavailable => Self::AiService,
            CommandErrorCode::LoupistStorageUnavailable
            | CommandErrorCode::StoreBusy
            | CommandErrorCode::PrivateStorage => Self::Storage,
            _ => Self::Incomplete,
        }
    }

    fn from_chat(kind: ChatFailureKind) -> Self {
        match kind {
            ChatFailureKind::NeedsReconnect
            | ChatFailureKind::OutOfCredit
            | ChatFailureKind::PlanLimit
            | ChatFailureKind::PlanNotEligible => Self::AiAccount,
            ChatFailureKind::ProviderTimeout => Self::TimedOut,
            ChatFailureKind::ProviderError
            | ChatFailureKind::Offline
            | ChatFailureKind::ProviderUnavailable
            | ChatFailureKind::RateLimited
            | ChatFailureKind::PiExited
            | ChatFailureKind::ProtocolError => Self::AiService,
            ChatFailureKind::ModelGone => Self::Settings,
            ChatFailureKind::StoreFailed | ChatFailureKind::MemoryCommitFailed => Self::Storage,
            _ => Self::Incomplete,
        }
    }

    fn message(self, names: &str, language: &str, multiple: bool) -> String {
        let price = if multiple { "prices" } else { "a price" };
        match (self, language) {
            (Self::MarketData, "ko") => format!("시장 데이터 플랫폼에 연결하지 못해 {names}의 가격을 가져오지 못했습니다."),
            (Self::MarketData, _) => format!("The market data platform could not connect to look up {price} for {names}."),
            (Self::AiAccount, "ko") => format!("{names}의 가격 조회를 마치려면 설정 › AI 계정에서 계정 상태를 확인하십시오."),
            (Self::AiAccount, _) => format!("Check your AI account in Settings › AI accounts to finish looking up {price} for {names}."),
            (Self::AiService, "ko") => format!("AI 서비스 오류로 {names}의 가격 조회를 마치지 못했습니다."),
            (Self::AiService, _) => format!("The AI service could not finish looking up {price} for {names}."),
            (Self::Settings, "ko") => format!("{names}의 가격 조회를 시작할 수 없습니다. 설정 › 대화 기본값에서 모델을 확인하십시오."),
            (Self::Settings, _) => format!("Could not look up {price} for {names}. Check the model in Settings › Chat defaults."),
            (Self::Storage, "ko") => format!("저장소 오류로 {names}의 가격을 저장하지 못했습니다."),
            (Self::Storage, _) => format!("A storage error prevented saving {price} for {names}."),
            (Self::TimedOut, "ko") => format!("시간이 초과되어 {names}의 가격 조회를 마치지 못했습니다."),
            (Self::TimedOut, _) => format!("The price lookup timed out for {names}."),
            (Self::Incomplete, "ko") => format!("{names}의 가격을 저장하기 전에 조회가 끝났습니다. 자산 페이지에서 다시 시도하십시오."),
            (Self::Incomplete, _) => format!("The price lookup finished before saving {price} for {names}. Try again from the asset page."),
        }
    }
}

fn report_missing_prices(
    state: &AppState,
    loupist: &str,
    run_id: &str,
    assets: &[AssetRow],
    language: &str,
    reply: Option<&str>,
    failure: Option<SetupFailure>,
) -> Result<(), CommandError> {
    let missing = with_assets(state, loupist, false, |tx| {
        let mut names = Vec::new();
        for asset in assets {
            let saved = saved_read::load(tx, loupist, &asset.asset_id)?;
            if saved.is_none_or(|saved| saved.read.state != PriceReadState::Ready) {
                names.push(asset.name.as_str());
            }
        }
        Ok(names)
    })?;
    if missing.is_empty() {
        return Ok(());
    }
    let reply = reply.filter(|text| !text.trim().is_empty());
    let reason =
        |failure: SetupFailure| failure.message(&missing.join(", "), language, missing.len() > 1);
    let content = match (failure, reply) {
        (None | Some(SetupFailure::Incomplete), Some(detail)) => detail.to_owned(),
        (Some(failure), Some(detail)) => format!("{}\n\n{detail}", reason(failure)),
        (failure, None) => reason(failure.unwrap_or(SetupFailure::Incomplete)),
    };
    crate::chat::home::queue_price_setup_reply(state, loupist, run_id, &content)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        chat::home::{deliver_finished_runs, ensure_home_thread},
        runs::coordinator::{RunKind, RunTarget},
    };

    #[test]
    fn price_setup_posts_one_reply_if_any_read_is_missing_and_survives_a_busy_bot() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("app");
        let state = AppState::for_folder_test(app_data.clone());
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, &root.path().join("workspace"), 1),
        );
        let samsung = state
            .store
            .seed_followed_listing(loupist, "005930", "KRX", Some("삼성전자"))
            .unwrap();
        let nvidia = state
            .store
            .seed_followed_listing(loupist, "NVDA", "NASDAQ", Some("Nvidia"))
            .unwrap();
        with_assets(&state, loupist, true, |tx| {
            crate::knowledge::assets::ensure_asset_page(tx, loupist, &nvidia, now_ms())?;
            saved_read::save(
                tx,
                loupist,
                &saved_read::StagedPriceRead {
                    exchange: None,
                    ack_ref: None,
                    expected: None,
                    expected_follow: None,
                    needs_follow: false,
                    history_dataset: None,
                    asset_id: nvidia.asset_id.clone(),
                    read: serde_json::from_value(json!({
                        "state":"ready",
                        "current":{
                            "tool":"quote",
                            "arguments":{"symbol":"NVDA"},
                            "fields":{"value":"/value","date":"/date","currency":"/currency"}
                        }
                    }))?,
                    price: serde_json::from_value(json!({
                        "value":159.0,
                        "date":"2026-11-18",
                        "currency":"USD",
                        "provider":"Yahoo Finance",
                        "dataset":{"dataset_id":"fixture","revision":1,"digest":"fixture"}
                    }))?,
                    history: Vec::new(),
                },
            )
        })
        .unwrap();

        let home = ensure_home_thread(&state, loupist).unwrap();
        report_missing_prices(
            &state,
            loupist,
            "price-setup-ready",
            std::slice::from_ref(&nvidia),
            "en",
            Some("Nvidia: saved."),
            Some(SetupFailure::MarketData),
        )
        .unwrap();
        assert!(ensure_home_thread(&state, loupist)
            .unwrap()
            .messages
            .is_empty());

        let running = state
            .register_run(
                "bot-turn".into(),
                loupist.into(),
                RunKind::Chat,
                RunTarget::ChatThread(home.id),
            )
            .unwrap();
        let assets = [samsung, nvidia];
        let reply = "삼성전자: 시세 기준일을 확인할 수 없습니다.\nNvidia: saved.";
        report_missing_prices(
            &state,
            loupist,
            "price-setup-mixed",
            &assets,
            "ko",
            Some(reply),
            None,
        )
        .unwrap();
        assert!(ensure_home_thread(&state, loupist)
            .unwrap()
            .messages
            .is_empty());

        drop(running);
        state.close_for_restart_test();
        let state = AppState::for_folder_test(app_data);
        assert_eq!(deliver_finished_runs(&state, loupist).unwrap(), 1);
        assert_eq!(deliver_finished_runs(&state, loupist).unwrap(), 0);
        let messages = ensure_home_thread(&state, loupist).unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, reply);

        report_missing_prices(
            &state,
            loupist,
            "platform-unavailable",
            &assets,
            "en",
            None,
            Some(SetupFailure::MarketData),
        )
        .unwrap();
        let messages = ensure_home_thread(&state, loupist).unwrap().messages;
        assert_eq!(
            messages.last().unwrap().content,
            "The market data platform could not connect to look up a price for 삼성전자."
        );

        for (language, expected) in [
            ("en", "The price lookup timed out for 삼성전자."),
            (
                "ko",
                "시간이 초과되어 삼성전자의 가격 조회를 마치지 못했습니다.",
            ),
        ] {
            let id = format!("price-setup-failed-{language}");
            report_missing_prices(
                &state,
                loupist,
                &id,
                &assets,
                language,
                None,
                Some(SetupFailure::from_chat(ChatFailureKind::ProviderTimeout)),
            )
            .unwrap();
            let messages = ensure_home_thread(&state, loupist).unwrap().messages;
            assert_eq!(messages.last().unwrap().content, expected);
        }
    }

    #[tokio::test]
    async fn preflight_configuration_and_auth_failures_reach_bot() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("app");
        let mut state = AppState::for_folder_test(app_data.clone());
        let loupist = "loupist-a";
        let workspace = root.path().join("workspace");
        crate::test_fixtures::create_folder_loupist(&state.store, loupist, &workspace);
        let asset = state
            .store
            .seed_followed_listing(loupist, "005930", "KRX", Some("삼성전자"))
            .unwrap();
        let assets = BTreeSet::from([asset.asset_id.clone()]);
        let project_config = workspace.join(".loupist/config.toml");
        std::fs::write(
            app_data.join("config.toml"),
            "[appearance]\nlanguage = 'ko'\n",
        )
        .unwrap();
        std::fs::write(&project_config, "[chat]\nthinking_level = 42\n").unwrap();

        let lookup = |_: super::super::wire::SavedReadCall| async { Err(PriceReadState::Failed) };
        let error = launch_with_read(&state, loupist, &assets, false, lookup)
            .await
            .unwrap_err();
        assert_eq!(error.code, "invalid_configuration");
        let home = ensure_home_thread(&state, loupist).unwrap();
        assert!(!home.memory_policy.use_memory && !home.memory_policy.update_memory);
        assert_eq!(
            home.messages[0].content,
            "삼성전자의 가격 조회를 시작할 수 없습니다. 설정 › 대화 기본값에서 모델을 확인하십시오."
        );

        std::fs::write(&project_config, "[chat]\nmodel_profile_id = 'fixture'\n").unwrap();
        let mut catalog = state.model_catalog().unwrap();
        // A custom provider has no host environment credential.
        catalog.models[0].provider = "custom-fixture".into();
        state.set_model_catalog(catalog).unwrap();
        Arc::make_mut(&mut state.artifacts).pi = Some(crate::app::PiArtifacts {
            executable: root.path().join("unused-executable"),
            runtime_dir: root.path().into(),
            extension: root.path().join("unused-extension"),
            provider_extension: root.path().join("unused-provider-extension"),
            system_prompt: root.path().join("unused-prompt"),
            provider: String::new(),
            model: String::new(),
            thinking_level: String::new(),
            run_options: BTreeMap::new(),
            provider_credential: None,
        });
        let auth = app_data.join("pi/auth.json");
        crate::fs::artifact_trust::ensure_private_regular_file(&auth).unwrap();
        std::fs::write(&auth, "{").unwrap();

        let error = launch_with_read(&state, loupist, &assets, false, lookup)
            .await
            .unwrap_err();
        assert_eq!(error.message, "Pi auth file is invalid");
        let home = ensure_home_thread(&state, loupist).unwrap();
        assert_eq!(home.messages.len(), 2);
        assert_eq!(
            home.messages[1].content,
            "삼성전자의 가격 조회를 마치려면 설정 › AI 계정에서 계정 상태를 확인하십시오."
        );
        assert!(!state.price_setup.is_running(loupist, &asset.asset_id));
    }

    #[tokio::test]
    async fn price_setup_skips_in_flight_assets_per_loupist_and_releases_them() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        std::fs::write(
            state.artifacts.app_data_dir.join("config.toml"),
            "[appearance]\nlanguage = 'en'\n",
        )
        .unwrap();
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile("loupist-a", root.path(), 1),
        );
        let asset = state
            .store
            .seed_followed_listing("loupist-a", "005930", "KRX", Some("Samsung"))
            .unwrap();
        let assets = BTreeSet::from([asset.asset_id.clone()]);
        state
            .price_setup
            .pending
            .lock()
            .unwrap()
            .insert("loupist-a".into(), assets.clone());
        let reservation = PendingSetup {
            setup: state.price_setup.clone(),
            loupist: "loupist-a".into(),
            assets: assets.clone(),
        };

        assert!(state.price_setup.is_running("loupist-a", &asset.asset_id));
        assert!(!state.price_setup.is_running("loupist-b", &asset.asset_id));
        // There is no configured model, so success proves we skipped launch.
        launch(&state, "loupist-a", &assets, true).await.unwrap();
        drop(reservation);
        assert!(!state.price_setup.is_running("loupist-a", &asset.asset_id));
        assert!(launch(&state, "loupist-a", &assets, true).await.is_err());
        assert!(!state.price_setup.is_running("loupist-a", &asset.asset_id));
        let home = ensure_home_thread(&state, "loupist-a").unwrap();
        let messages = home.messages;
        let reply = &messages.last().unwrap().content;
        assert!(
            reply.contains("Samsung") && reply.contains("AI account"),
            "{reply}"
        );
    }

    #[tokio::test]
    async fn queued_price_setup_waits_then_rechecks_the_follow() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, root.path(), 1),
        );
        let asset = state
            .store
            .seed_followed_listing(loupist, "AAPL", "US", Some("Apple"))
            .unwrap();
        let assets = BTreeSet::from([asset.asset_id.clone()]);
        let active = state.price_setup.background.acquire_many(3).await.unwrap();
        let queued = launch(&state, loupist, &assets, false);
        tokio::pin!(queued);
        assert!(futures_util::poll!(&mut queued).is_pending());
        assert!(!state.price_setup.is_running(loupist, &asset.asset_id));
        state
            .store
            .set_asset_followed(loupist, &asset.asset_id, None)
            .unwrap();

        drop(active);
        queued.await.unwrap();
        assert!(!state.price_setup.is_running(loupist, &asset.asset_id));
    }

    #[tokio::test]
    async fn an_interactive_read_completes_with_background_and_delegated_slots_occupied() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, root.path(), 1),
        );
        let asset = state
            .store
            .seed_followed_listing(loupist, "005930", "KRX", Some("삼성전자"))
            .unwrap();
        let background = state.price_setup.background.acquire_many(3).await.unwrap();
        let delegated = state.price_setup.delegated.lock().await;
        let ids = BTreeSet::from([asset.asset_id.clone()]);
        let read = launch_with_read(&state, loupist, &ids, true, |call| async move {
            if call.arguments["symbol"] == "005930.KQ" {
                return Err(PriceReadState::Failed);
            }
            assert_eq!(call.arguments["symbol"], "005930.KS");
            Ok((
                json!({"currency":"KRW","structuredContent":{"results":[{"date":"2026-11-24","close":72000.0}]}}),
                "yfinance".into(),
                None,
                crate::datasets::DatasetRef {
                    dataset_id: "fixture".into(),
                    revision: 1,
                    digest: "fixture".into(),
                },
            ))
        });
        tokio::time::timeout(Duration::from_secs(1), read)
            .await
            .unwrap()
            .unwrap();
        assert!(!state.price_setup.is_running(loupist, &asset.asset_id));
        let saved = with_assets(&state, loupist, false, |tx| {
            saved_read::load(tx, loupist, &asset.asset_id)
        })
        .unwrap()
        .unwrap();
        assert_eq!(saved.price.unwrap().currency.as_deref(), Some("KRW"));
        drop((background, delegated));
    }

    #[tokio::test]
    async fn each_asset_keeps_its_latest_two_setup_sessions_and_any_the_user_wrote_in() {
        use crate::{domain::ChatRole, test_fixtures::chat_message};
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        let loupist = "loupist-a";
        crate::commands::tests::seed_profile(
            &state.store,
            &crate::commands::tests::profile(loupist, root.path(), 1),
        );
        let row = |id: &str| AssetRow {
            asset_id: id.into(),
            name: id.to_uppercase(),
            reference: None,
            followed_at_ms: None,
            created_at_ms: 0,
        };
        let session = |id: &str, at: i64, request: Option<String>, written: bool| {
            let mut chat = crate::commands::tests::chat(id, loupist, at);
            if let Some(request) = request {
                chat.messages.push(chat_message(
                    &format!("{id}-request"),
                    ChatRole::User,
                    &request,
                ));
                chat.messages.push(chat_message(
                    &format!("{id}-answer"),
                    ChatRole::Assistant,
                    "Saved a price read.",
                ));
            }
            if written {
                chat.messages.push(chat_message(
                    &format!("{id}-reply"),
                    ChatRole::User,
                    "Use the KRX close instead.",
                ));
            }
            state.store.create_chat(&chat).unwrap();
        };
        let asks = |ids: &[&str]| {
            let rows = ids.iter().map(|id| row(id)).collect::<Vec<_>>();
            let request = setup_request("en", &rows);
            assert_eq!(
                request_assets(&request),
                Some(ids.iter().map(|id| id.to_string()).collect())
            );
            Some(request)
        };
        session("price-setup-written", 1, asks(&["a"]), true);
        session("price-setup-oldest", 2, asks(&["a"]), false);
        session("price-setup-only-b", 3, asks(&["a", "b"]), false);
        session("price-setup-second", 4, asks(&["a"]), false);
        session("price-setup-latest", 5, asks(&["a"]), false);
        session("price-setup-empty", 6, None, false);
        session("price-setup-unread", 0, Some("Find a price.".into()), false);
        // Another chat with a setup-looking request is not price setup.
        session("chat-a", 0, asks(&["a"]), false);

        assert_eq!(release_sessions(&state, loupist), 2);
        let left = state
            .store
            .list_chats_for_loupist(loupist)
            .unwrap()
            .into_iter()
            .map(|chat| chat.id)
            .collect::<BTreeSet<_>>();
        assert_eq!(
            left,
            BTreeSet::from(
                [
                    "chat-a",
                    "price-setup-latest",
                    "price-setup-only-b",
                    "price-setup-second",
                    "price-setup-unread",
                    "price-setup-written",
                ]
                .map(String::from)
            )
        );
        assert_eq!(release_sessions(&state, loupist), 0);
    }

    #[tokio::test]
    async fn price_setup_runs_only_for_what_its_loupist_follows() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::for_test(root.path().join("app"));
        for id in ["loupist-a", "loupist-b"] {
            crate::commands::tests::seed_profile(
                &state.store,
                &crate::commands::tests::profile(id, &root.path().join(id), 1),
            );
        }
        let asset = state
            .store
            .seed_followed_listing("loupist-a", "005930", "KRX", Some("Samsung"))
            .unwrap();
        let assets = BTreeSet::from([asset.asset_id.clone()]);
        // B does not follow it, so nothing starts; there is no model, so A's attempt fails.
        launch(&state, "loupist-b", &assets, true).await.unwrap();
        assert!(launch(&state, "loupist-a", &assets, true).await.is_err());
    }
}
