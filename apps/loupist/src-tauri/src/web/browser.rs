mod history;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{
    ipc::Channel,
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder},
    LogicalPosition, LogicalSize, Manager, State, Webview, WebviewUrl, Window,
};
use uuid::Uuid;

use crate::app::{AppState, CommandError};

const MAX_BROWSER_TABS: usize = 12;
const MAX_URL_BYTES: usize = 8 * 1024;
const DEFAULT_HIDDEN_TAB_IDLE_TTL: Duration = Duration::from_secs(3 * 60);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl BrowserBounds {
    fn constrained(&self, max_width: f64, max_height: f64) -> Result<Self, CommandError> {
        if ![
            self.x,
            self.y,
            self.width,
            self.height,
            max_width,
            max_height,
        ]
        .into_iter()
        .all(f64::is_finite)
            || self.x < 0.0
            || self.y < 0.0
            || self.width < 1.0
            || self.height < 1.0
            || max_width < 1.0
            || max_height < 1.0
        {
            return Err(CommandError::invalid("browser bounds are invalid"));
        }
        let x = self.x.min(max_width - 1.0);
        let y = self.y.min(max_height - 1.0);
        Ok(Self {
            x,
            y,
            width: self.width.min(max_width - x).max(1.0),
            height: self.height.min(max_height - y).max(1.0),
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct BrowserTabState {
    pub tab_id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    #[cfg_attr(test, ts(optional = nullable))]
    pub can_go_back: Option<bool>,
    #[cfg_attr(test, ts(optional = nullable))]
    pub can_go_forward: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BrowserTabEvent {
    HistoryChanged {
        tab_id: String,
        can_go_back: bool,
        can_go_forward: bool,
    },
    LoadStarted {
        tab_id: String,
        url: String,
    },
    LoadFinished {
        tab_id: String,
        url: String,
    },
    TitleChanged {
        tab_id: String,
        title: String,
    },
    OpenRequested {
        tab_id: String,
        url: String,
    },
    NavigationBlocked {
        tab_id: String,
        reason: BrowserUrlError,
    },
    DownloadBlocked {
        tab_id: String,
        url: String,
    },
}

fn queue_browser_event(channel: Channel<BrowserTabEvent>, event: BrowserTabEvent) {
    // Wry invokes navigation and page callbacks while its window registry is borrowed.
    // Channel::send evaluates JavaScript in the main webview, which would re-enter that
    // registry and panic on macOS. Tokio never polls a spawned task synchronously, so
    // sending from the runtime worker queues the WebView operation after the callback.
    tauri::async_runtime::spawn(async move {
        let _ = channel.send(event);
    });
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BrowserTabOpenRequest {
    pub url: String,
    pub bounds: BrowserBounds,
    pub visible: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BrowserTabRequest {
    pub tab_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BrowserTabNavigateRequest {
    pub tab_id: String,
    pub url: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BrowserHistoryDirection {
    Back,
    Forward,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BrowserTabHistoryRequest {
    pub tab_id: String,
    pub direction: BrowserHistoryDirection,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct BrowserTabBoundsRequest {
    pub tab_id: String,
    pub bounds: BrowserBounds,
    pub visible: bool,
}

#[derive(Clone, Debug)]
struct BrowserRecord {
    label: String,
    bounds_lock: Arc<tokio::sync::Mutex<()>>,
    url: String,
    title: String,
    loading: bool,
    visible: bool,
    hidden_since: Option<tokio::time::Instant>,
    history: Option<(bool, bool)>,
    history_events: Option<tokio::sync::mpsc::UnboundedSender<BrowserTabEvent>>,
    #[cfg(windows)]
    history_token: Option<i64>,
}

impl BrowserRecord {
    fn state(&self, tab_id: &str) -> BrowserTabState {
        BrowserTabState {
            tab_id: tab_id.to_owned(),
            url: self.url.clone(),
            title: self.title.clone(),
            loading: self.loading,
            can_go_back: self.history.map(|(back, _)| back),
            can_go_forward: self.history.map(|(_, forward)| forward),
        }
    }
}

#[derive(Clone)]
pub struct BrowserManager {
    registry: Arc<Mutex<BrowserRegistry>>,
    profile_dir: PathBuf,
    idle_ttl: Duration,
    closing: Arc<AtomicBool>,
    changes: tokio::sync::watch::Sender<u64>,
}

struct BrowserRegistry {
    tabs: HashMap<String, BrowserRecord>,
    generation: u64,
    reaper: Option<tokio::task::JoinHandle<()>>,
}

struct BoundsTransition {
    tab_id: String,
    label: String,
    generation: u64,
    visible: bool,
    prev_visible: bool,
    prev_hidden_since: Option<tokio::time::Instant>,
}

impl BrowserRegistry {
    fn earliest_hidden_deadline(&self, ttl: Duration) -> Option<tokio::time::Instant> {
        self.tabs
            .values()
            .filter(|record| !record.visible)
            .filter_map(|record| record.hidden_since)
            .min()
            .map(|since| since + ttl)
    }

    fn take_expired_hidden(
        &mut self,
        ttl: Duration,
        now: tokio::time::Instant,
    ) -> Vec<BrowserRecord> {
        let expired_ids = self
            .tabs
            .iter()
            .filter(|(_, record)| {
                !record.visible
                    && record
                        .hidden_since
                        .is_some_and(|since| now.saturating_duration_since(since) >= ttl)
            })
            .map(|(tab_id, _)| tab_id.clone())
            .collect::<Vec<_>>();
        expired_ids
            .into_iter()
            .filter_map(|tab_id| self.tabs.remove(&tab_id))
            .collect()
    }
}

impl BrowserManager {
    pub fn new(profile_dir: PathBuf) -> Self {
        Self::with_idle_ttl(profile_dir, DEFAULT_HIDDEN_TAB_IDLE_TTL)
    }

    pub(crate) fn with_idle_ttl(profile_dir: PathBuf, idle_ttl: Duration) -> Self {
        let (changes, _) = tokio::sync::watch::channel(0);
        Self {
            registry: Arc::new(Mutex::new(BrowserRegistry {
                tabs: HashMap::new(),
                generation: 0,
                reaper: None,
            })),
            profile_dir,
            idle_ttl,
            closing: Arc::new(AtomicBool::new(false)),
            changes,
        }
    }

    fn notify_change(&self) {
        self.changes
            .send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    fn reserve(&self, url: &tauri::Url) -> Result<(BrowserTabState, u64), CommandError> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?;
        if registry.tabs.len() >= MAX_BROWSER_TABS {
            return Err(CommandError::conflict(
                "close a browser tab before opening another one",
            ));
        }
        let tab_id = Uuid::new_v4().to_string();
        let record = BrowserRecord {
            label: format!("browser-{tab_id}"),
            bounds_lock: Arc::new(tokio::sync::Mutex::new(())),
            url: url.as_str().to_owned(),
            title: url.host_str().unwrap_or("Web page").to_owned(),
            loading: true,
            visible: false,
            hidden_since: None,
            history: None,
            history_events: None,
            #[cfg(windows)]
            history_token: None,
        };
        let state = record.state(&tab_id);
        registry.tabs.insert(tab_id, record);
        Ok((state, registry.generation))
    }

    fn begin_set_bounds(
        &self,
        tab_id: &str,
        visible: bool,
    ) -> Result<BoundsTransition, CommandError> {
        let transition = {
            let mut registry = self
                .registry
                .lock()
                .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?;
            let generation = registry.generation;
            let record = registry
                .tabs
                .get_mut(tab_id)
                .ok_or_else(|| CommandError::not_found("Browser tab"))?;
            let transition = BoundsTransition {
                tab_id: tab_id.to_owned(),
                label: record.label.clone(),
                generation,
                visible,
                prev_visible: record.visible,
                prev_hidden_since: record.hidden_since,
            };
            if visible {
                // Claim visibility atomically so the idle reaper cannot evict
                // this tab while native bounds/show runs on the window.
                record.visible = true;
                record.hidden_since = None;
            }
            transition
        };
        if visible {
            self.notify_change();
        }
        Ok(transition)
    }

    async fn set_bounds(
        &self,
        tab_id: &str,
        visible: bool,
        apply: impl AsyncFnOnce(&str) -> Result<(), CommandError>,
        ensure_reaper: impl FnOnce(),
    ) -> Result<(), CommandError> {
        let bounds_lock = self
            .registry
            .lock()
            .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?
            .tabs
            .get(tab_id)
            .ok_or_else(|| CommandError::not_found("Browser tab"))?
            .bounds_lock
            .clone();
        // Keep the native dispatch and registry update in the same order
        // when two panel mounts submit bounds for the same child.
        let _bounds_guard = bounds_lock.lock().await;
        let transition = self.begin_set_bounds(tab_id, visible)?;
        let result = apply(&transition.label).await;
        let finished =
            self.finish_set_bounds(transition, result.is_ok(), tokio::time::Instant::now());
        if matches!(finished, Ok(true)) {
            ensure_reaper();
        }
        result.and(finished.map(|_| ()))
    }

    fn finish_set_bounds(
        &self,
        transition: BoundsTransition,
        succeeded: bool,
        now: tokio::time::Instant,
    ) -> Result<bool, CommandError> {
        let (notify, result) = {
            let mut registry = self
                .registry
                .lock()
                .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?;
            if !succeeded {
                let mut notify = false;
                let mut should_reap = false;
                if transition.visible && registry.generation == transition.generation {
                    if let Some(record) = registry.tabs.get_mut(&transition.tab_id) {
                        record.visible = transition.prev_visible;
                        record.hidden_since = transition.prev_hidden_since;
                        notify = true;
                        should_reap = !transition.prev_visible;
                    }
                }
                (notify, Ok(should_reap))
            } else if registry.generation != transition.generation {
                (false, Err(CommandError::not_found("Browser tab")))
            } else if let Some(record) = registry.tabs.get_mut(&transition.tab_id) {
                if !transition.visible {
                    record.visible = false;
                    record.hidden_since.get_or_insert(now);
                    (true, Ok(true))
                } else {
                    (false, Ok(false))
                }
            } else {
                (false, Err(CommandError::not_found("Browser tab")))
            }
        };
        if notify {
            self.notify_change();
        }
        result
    }

    fn mark_visibility(&self, tab_id: &str, visible: bool, now: tokio::time::Instant) -> bool {
        let updated = if let Ok(mut registry) = self.registry.lock() {
            if let Some(record) = registry.tabs.get_mut(tab_id) {
                record.visible = visible;
                if visible {
                    record.hidden_since = None;
                } else {
                    record.hidden_since.get_or_insert(now);
                }
                true
            } else {
                false
            }
        } else {
            false
        };
        if updated {
            self.notify_change();
        }
        updated
    }

    fn touch_if_hidden(&self, tab_id: &str, now: tokio::time::Instant) {
        let touched = if let Ok(mut registry) = self.registry.lock() {
            if let Some(record) = registry.tabs.get_mut(tab_id) {
                if !record.visible {
                    record.hidden_since = Some(now);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };
        if touched {
            self.notify_change();
        }
    }

    fn ensure_reaper_running(&self, window: &Window) {
        let window = window.clone();
        self.ensure_reaper_with_closer(move |record| {
            let window = window.clone();
            async move { close_record_webview(&window, record).await }
        });
    }

    fn ensure_reaper_with_closer<F, Fut>(&self, close_record: F)
    where
        F: Fn(BrowserRecord) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        if self.closing.load(Ordering::Acquire) {
            return;
        }
        let Ok(mut registry) = self.registry.lock() else {
            return;
        };
        if registry.earliest_hidden_deadline(self.idle_ttl).is_none() {
            return;
        }
        if registry
            .reaper
            .as_ref()
            .is_some_and(|handle| !handle.is_finished())
        {
            self.notify_change();
            return;
        }
        let manager = self.clone();
        let close_record = Arc::new(close_record);
        registry.reaper = Some(tokio::spawn(async move {
            manager.run_reaper(close_record).await;
        }));
    }

    async fn run_reaper<F, Fut>(&self, close_record: Arc<F>)
    where
        F: Fn(BrowserRecord) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let mut changes = self.changes.subscribe();
        loop {
            let (expired, next_deadline, should_exit) = {
                let Ok(mut registry) = self.registry.lock() else {
                    return;
                };
                changes.borrow_and_update();
                if self.closing.load(Ordering::Acquire) {
                    registry.reaper = None;
                    (Vec::new(), None, true)
                } else {
                    let now = tokio::time::Instant::now();
                    let expired = registry.take_expired_hidden(self.idle_ttl, now);
                    if !expired.is_empty() {
                        (expired, None, false)
                    } else if let Some(deadline) = registry.earliest_hidden_deadline(self.idle_ttl)
                    {
                        (Vec::new(), Some(deadline), false)
                    } else {
                        registry.reaper = None;
                        (Vec::new(), None, true)
                    }
                }
            };
            if !expired.is_empty() {
                for record in expired {
                    close_record(record).await;
                }
                continue;
            }
            if should_exit {
                return;
            }
            if let Some(deadline) = next_deadline {
                tokio::select! {
                    biased;
                    _ = changes.changed() => {}
                    _ = tokio::time::sleep_until(deadline) => {}
                }
            }
        }
    }

    pub(crate) async fn close_all_for_window(&self, window: &Window) -> Result<(), CommandError> {
        let drained = self.reset()?;
        self.notify_change();
        for record in drained {
            close_record_webview(window, record).await;
        }
        Ok(())
    }

    pub(crate) async fn shutdown(&self) {
        self.closing.store(true, Ordering::Release);
        self.notify_change();
        let reaper = self
            .registry
            .lock()
            .ok()
            .and_then(|mut registry| registry.reaper.take());
        if let Some(reaper) = reaper {
            let _ = reaper.await;
        }
    }

    #[cfg(test)]
    fn has_reaper(&self) -> bool {
        self.registry.lock().ok().is_some_and(|registry| {
            registry
                .reaper
                .as_ref()
                .is_some_and(|handle| !handle.is_finished())
        })
    }

    fn owns(&self, tab_id: &str, generation: u64) -> Result<bool, CommandError> {
        let registry = self
            .registry
            .lock()
            .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?;
        Ok(registry.generation == generation && registry.tabs.contains_key(tab_id))
    }

    fn label(&self, tab_id: &str) -> Result<String, CommandError> {
        validate_tab_id(tab_id)?;
        self.registry
            .lock()
            .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?
            .tabs
            .get(tab_id)
            .map(|record| record.label.clone())
            .ok_or_else(|| CommandError::not_found("Browser tab"))
    }

    fn remove(&self, tab_id: &str) -> Result<Option<BrowserRecord>, CommandError> {
        validate_tab_id(tab_id)?;
        Ok(self
            .registry
            .lock()
            .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?
            .tabs
            .remove(tab_id))
    }

    fn reset(&self) -> Result<Vec<BrowserRecord>, CommandError> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| CommandError::internal("browser registry lock was poisoned"))?;
        registry.generation = registry.generation.wrapping_add(1);
        Ok(registry.tabs.drain().map(|(_, record)| record).collect())
    }

    fn can_request_popup(&self) -> bool {
        self.registry
            .lock()
            .map(|registry| registry.tabs.len() < MAX_BROWSER_TABS)
            .unwrap_or(false)
    }

    fn update_load(&self, tab_id: &str, url: &str, loading: bool) -> bool {
        let Ok(url) = parse_http_url(url) else {
            return false;
        };
        if let Ok(mut registry) = self.registry.lock() {
            if let Some(record) = registry.tabs.get_mut(tab_id) {
                record.url = url.to_string();
                record.loading = loading;
                return true;
            }
        }
        false
    }

    #[cfg(windows)]
    fn take_history_token(&self, tab_id: &str) -> Option<i64> {
        self.registry
            .lock()
            .ok()?
            .tabs
            .get_mut(tab_id)?
            .history_token
            .take()
    }

    fn update_title(&self, tab_id: &str, title: &str) {
        if let Ok(mut registry) = self.registry.lock() {
            if let Some(record) = registry.tabs.get_mut(tab_id) {
                record.title = crate::util::shorten(title, 240);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BrowserUrlError {
    TooLong,
    Invalid,
    UnsupportedProtocol,
    Credentials,
}

impl BrowserUrlError {
    fn command_error(self) -> CommandError {
        let (code, message) = match self {
            Self::TooLong => ("browser_url_too_long", "external link URL is too long"),
            Self::Invalid => ("browser_url_invalid", "external link URL is invalid"),
            Self::UnsupportedProtocol => (
                "browser_url_unsupported_protocol",
                "only http and https links can be opened",
            ),
            Self::Credentials => (
                "browser_url_credentials",
                "links containing sign-in details cannot be opened",
            ),
        };
        CommandError::new(code, message)
    }
}

fn parse_http_url(raw: &str) -> Result<tauri::Url, BrowserUrlError> {
    if raw.len() > MAX_URL_BYTES {
        return Err(BrowserUrlError::TooLong);
    }
    let url = tauri::Url::parse(raw).map_err(|_| BrowserUrlError::Invalid)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(BrowserUrlError::UnsupportedProtocol);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(BrowserUrlError::Credentials);
    }
    Ok(url)
}

pub fn validated_http_url(raw: &str) -> Result<tauri::Url, CommandError> {
    parse_http_url(raw).map_err(BrowserUrlError::command_error)
}

fn navigation_policy(url: &tauri::Url) -> (bool, Option<BrowserUrlError>) {
    // Wry reports subframe actions here too, without frame identity. Sites create
    // blank analytics/widget frames; denying one is not a failure of the page.
    // These URLs remain blocked, including when requested as the main document.
    if url.scheme() == "about" && matches!(url.path(), "blank" | "srcdoc") {
        return (false, None);
    }
    match parse_http_url(url.as_str()) {
        Ok(_) => (true, None),
        Err(reason) => (false, Some(reason)),
    }
}

fn validate_tab_id(tab_id: &str) -> Result<(), CommandError> {
    Uuid::parse_str(tab_id)
        .map(|_| ())
        .map_err(|_| CommandError::invalid("browser tab id is invalid"))
}

fn main_window(webview: &Webview) -> Result<Window, CommandError> {
    if webview.label() != "main" {
        return Err(CommandError::invalid(
            "browser commands are available only to the main webview",
        ));
    }
    let window = webview.window();
    if window.label() != "main" {
        return Err(CommandError::invalid(
            "browser commands are available only in the main window",
        ));
    }
    Ok(window)
}

fn constrained_bounds(
    window: &Window,
    bounds: &BrowserBounds,
) -> Result<BrowserBounds, CommandError> {
    let scale = window
        .scale_factor()
        .map_err(|error| CommandError::internal(error.to_string()))?;
    let size = window
        .inner_size()
        .map_err(|error| CommandError::internal(error.to_string()))?
        .to_logical::<f64>(scale);
    // The renderer reports CSS pixels. The native child webview uses the owner
    // window's logical points, independent of the main webview's page zoom.
    let zoom = crate::app_menu::zoom_factor(window.app_handle());
    let bounds = bounds.constrained(size.width / zoom, size.height / zoom)?;
    BrowserBounds {
        x: bounds.x * zoom,
        y: bounds.y * zoom,
        width: (bounds.width * zoom).max(1.0),
        height: (bounds.height * zoom).max(1.0),
    }
    .constrained(size.width, size.height)
}

async fn close_record_webview(window: &Window, record: BrowserRecord) {
    if let Some(webview) = window.get_webview(&record.label) {
        #[cfg(windows)]
        if let Some(token) = record.history_token {
            history::detach_history_token(token, &webview).await;
        }
        let _ = webview.close();
    }
}

pub(crate) fn reset_window(webview: &Webview) {
    let app = webview.app_handle().clone();
    let window = webview.window();
    if window.label() != "main" {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app.try_state::<AppState>() {
            let _ = state.browser.close_all_for_window(&window).await;
        }
    });
}

fn browser_webview(
    window: &Window,
    manager: &BrowserManager,
    tab_id: &str,
) -> Result<tauri::Webview, CommandError> {
    let label = manager.label(tab_id)?;
    window
        .get_webview(&label)
        .ok_or_else(|| CommandError::not_found("Browser webview"))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tab_open(
    request: BrowserTabOpenRequest,
    on_event: Channel<BrowserTabEvent>,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<BrowserTabState, CommandError> {
    let window = main_window(&webview)?;
    let url = validated_http_url(&request.url)?;
    let bounds = constrained_bounds(&window, &request.bounds)?;
    let (initial, generation) = state.browser.reserve(&url)?;
    let tab_id = initial.tab_id.clone();
    let label = state.browser.label(&tab_id)?;

    let navigation_tab_id = tab_id.clone();
    let navigation_events = on_event.clone();
    let load_tab_id = tab_id.clone();
    let load_events = on_event.clone();
    let load_manager = state.browser.clone();
    let title_tab_id = tab_id.clone();
    let title_events = on_event.clone();
    let title_manager = state.browser.clone();
    let popup_tab_id = tab_id.clone();
    let popup_events = on_event.clone();
    let popup_manager = state.browser.clone();
    let download_tab_id = tab_id.clone();
    let download_events = on_event.clone();
    let navigation_manager = state.browser.clone();
    let navigation_window = window.clone();
    let navigation_label = label.clone();

    #[cfg(windows)]
    let profile_dir = dunce::simplified(&state.browser.profile_dir).to_path_buf();
    #[cfg(not(windows))]
    let profile_dir = state.browser.profile_dir.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .data_directory(profile_dir)
        .incognito(false)
        .on_navigation(move |next| {
            let (allowed, reason) = navigation_policy(next);
            if let Some(reason) = reason {
                queue_browser_event(
                    navigation_events.clone(),
                    BrowserTabEvent::NavigationBlocked {
                        tab_id: navigation_tab_id.clone(),
                        reason,
                    },
                );
            }
            if allowed {
                let manager = navigation_manager.clone();
                let id = navigation_tab_id.clone();
                let window = navigation_window.clone();
                let label = navigation_label.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(view) = window.get_webview(&label) {
                        manager.refresh_history(&id, &view);
                    }
                });
            }
            allowed
        })
        .on_page_load(move |webview, payload| {
            // Wry's load callback reads the webview's main-document URL, rather
            // than the target URL from the all-frame navigation callback above.
            let url = payload.url().as_str().to_owned();
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            if !load_manager.update_load(&load_tab_id, &url, loading) {
                return;
            }
            let event = if loading {
                BrowserTabEvent::LoadStarted {
                    tab_id: load_tab_id.clone(),
                    url,
                }
            } else {
                BrowserTabEvent::LoadFinished {
                    tab_id: load_tab_id.clone(),
                    url,
                }
            };
            load_manager.defer_history(&load_tab_id, webview);
            queue_browser_event(load_events.clone(), event);
        })
        .on_document_title_changed(move |webview, title| {
            title_manager.defer_history(&title_tab_id, webview);
            title_manager.update_title(&title_tab_id, &title);
            queue_browser_event(
                title_events.clone(),
                BrowserTabEvent::TitleChanged {
                    tab_id: title_tab_id.clone(),
                    title: crate::util::shorten(&title, 240),
                },
            );
        })
        .on_new_window(move |next, _features| {
            if popup_manager.can_request_popup() && validated_http_url(next.as_str()).is_ok() {
                queue_browser_event(
                    popup_events.clone(),
                    BrowserTabEvent::OpenRequested {
                        tab_id: popup_tab_id.clone(),
                        url: next.as_str().to_owned(),
                    },
                );
            }
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            if let DownloadEvent::Requested { url, .. } = event {
                queue_browser_event(
                    download_events.clone(),
                    BrowserTabEvent::DownloadBlocked {
                        tab_id: download_tab_id.clone(),
                        url: url.as_str().to_owned(),
                    },
                );
            }
            false
        });

    let webview = match window.add_child(
        builder,
        LogicalPosition::new(bounds.x, bounds.y),
        LogicalSize::new(bounds.width, bounds.height),
    ) {
        Ok(webview) => webview,
        Err(error) => {
            let _ = state.browser.remove(&tab_id);
            return Err(CommandError::internal(format!(
                "could not open browser tab: {error}"
            )));
        }
    };
    if !state.browser.owns(&tab_id, generation)? {
        let _ = webview.close();
        let _ = state.browser.remove(&tab_id);
        return Err(CommandError::conflict(
            "browser tab was closed before it attached",
        ));
    }
    if !request.visible {
        if let Err(error) = webview.hide() {
            let _ = webview.close();
            let _ = state.browser.remove(&tab_id);
            return Err(CommandError::internal(error.to_string()));
        }
    }
    match state
        .browser
        .attach_history(&tab_id, &webview, on_event)
        .await
    {
        Ok(snapshot) => {
            state
                .browser
                .mark_visibility(&tab_id, request.visible, tokio::time::Instant::now());
            if !request.visible {
                state.browser.ensure_reaper_running(&window);
            }
            Ok(snapshot)
        }
        Err(error) => {
            #[cfg(windows)]
            if let Ok(Some(record)) = state.browser.remove(&tab_id) {
                if let Some(token) = record.history_token {
                    history::detach_history_token(token, &webview).await;
                }
            }
            #[cfg(not(windows))]
            let _ = state.browser.remove(&tab_id);
            let _ = webview.close();
            Err(error)
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tab_navigate(
    request: BrowserTabNavigateRequest,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let window = main_window(&webview)?;
    let url = validated_http_url(&request.url)?;
    state
        .browser
        .touch_if_hidden(&request.tab_id, tokio::time::Instant::now());
    browser_webview(&window, &state.browser, &request.tab_id)?
        .navigate(url)
        .map_err(|error| CommandError::internal(error.to_string()))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tab_history(
    request: BrowserTabHistoryRequest,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let window = main_window(&webview)?;
    let script = match request.direction {
        BrowserHistoryDirection::Back => "history.back()",
        BrowserHistoryDirection::Forward => "history.forward()",
    };
    state
        .browser
        .touch_if_hidden(&request.tab_id, tokio::time::Instant::now());
    let child = browser_webview(&window, &state.browser, &request.tab_id)?;
    child
        .eval(script)
        .map_err(|error| CommandError::internal(error.to_string()))?;
    state.browser.refresh_history(&request.tab_id, &child);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tab_reload(
    request: BrowserTabRequest,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let window = main_window(&webview)?;
    state
        .browser
        .touch_if_hidden(&request.tab_id, tokio::time::Instant::now());
    browser_webview(&window, &state.browser, &request.tab_id)?
        .reload()
        .map_err(|error| CommandError::internal(error.to_string()))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tab_set_bounds(
    request: BrowserTabBoundsRequest,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let window = main_window(&webview)?;
    state
        .browser
        .set_bounds(
            &request.tab_id,
            request.visible,
            async |label| {
                let bounds = constrained_bounds(&window, &request.bounds)?;
                let webview = window
                    .get_webview(label)
                    .ok_or_else(|| CommandError::not_found("Browser webview"))?;
                webview
                    .set_bounds(tauri::Rect {
                        position: tauri::Position::Logical(LogicalPosition::new(
                            bounds.x, bounds.y,
                        )),
                        size: tauri::Size::Logical(LogicalSize::new(bounds.width, bounds.height)),
                    })
                    .and_then(|_| {
                        if request.visible {
                            webview.show()
                        } else {
                            webview.hide()
                        }
                    })
                    .map_err(|error| CommandError::internal(error.to_string()))
            },
            || state.browser.ensure_reaper_running(&window),
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tab_close(
    request: BrowserTabRequest,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let window = main_window(&webview)?;
    let label = state.browser.label(&request.tab_id)?;
    if let Some(webview) = window.get_webview(&label) {
        #[cfg(windows)]
        if let Some(token) = state.browser.take_history_token(&request.tab_id) {
            history::detach_history_token(token, &webview).await;
        }
        webview
            .close()
            .map_err(|error| CommandError::internal(error.to_string()))?;
    }
    state
        .browser
        .remove(&request.tab_id)?
        .ok_or_else(|| CommandError::not_found("Browser tab"))?;
    state.browser.notify_change();
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_tabs_reset(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let window = main_window(&webview)?;
    state.browser.close_all_for_window(&window).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_exposes_unknown_history_before_native_attachment() {
        let manager = BrowserManager::new(PathBuf::from("profile"));
        let (state, _) = manager
            .reserve(&validated_http_url("https://example.com").unwrap())
            .unwrap();
        let state = serde_json::to_value(state).unwrap();
        for key in ["can_go_back", "can_go_forward"] {
            assert_eq!(state.get(key), Some(&serde_json::Value::Null));
        }
    }

    #[test]
    fn close_or_reset_invalidates_a_reserved_tab_before_its_webview_attaches() {
        for reset in [false, true] {
            let manager = BrowserManager::new(std::path::PathBuf::from("profile"));
            let url = validated_http_url("https://example.com/report").unwrap();
            let (reserved, generation) = manager.reserve(&url).unwrap();
            assert!(manager.owns(&reserved.tab_id, generation).unwrap());
            if reset {
                assert_eq!(manager.reset().unwrap().len(), 1);
            } else {
                assert!(manager.remove(&reserved.tab_id).unwrap().is_some());
            }
            assert!(!manager.owns(&reserved.tab_id, generation).unwrap());
            assert!(manager.label(&reserved.tab_id).is_err());
        }
    }

    #[test]
    fn url_policy_accepts_only_credential_free_http_urls() {
        for raw in [
            "https://example.com/path?q=1",
            "http://localhost:1420",
            "https://newsroom.arm.com/news/arm-announces-earnings-release-date-for-second-quarter-fiscal-year-ending-2027",
            "https://example.com/report%20notes#results",
        ] {
            assert!(validated_http_url(raw).is_ok(), "{raw}");
            assert_eq!(navigation_policy(&tauri::Url::parse(raw).unwrap()), (true, None));
        }
        for raw in [
            "about:blank",
            "about:srcdoc",
            "file:///tmp/example",
            "javascript:alert(1)",
            "data:text/html,test",
            "mailto:research@example.com",
            "https://user@example.com",
            "https://user:secret@example.com",
        ] {
            assert!(validated_http_url(raw).is_err(), "{raw}");
            assert!(
                !navigation_policy(&tauri::Url::parse(raw).unwrap()).0,
                "{raw}"
            );
        }
        assert!(validated_http_url(&format!(
            "https://example.com/{}",
            "x".repeat(MAX_URL_BYTES)
        ))
        .is_err());
    }

    #[test]
    fn blank_frame_requests_are_denied_without_poisoning_the_loaded_page() {
        let manager = BrowserManager::new(PathBuf::from("browser-test-profile"));
        let original = "https://newsroom.arm.com/news/results";
        let (tab, _) = manager
            .reserve(&validated_http_url(original).unwrap())
            .unwrap();
        assert!(manager.update_load(&tab.tab_id, original, false));
        manager.update_title(&tab.tab_id, "Earnings results");
        for raw in ["about:blank", "about:blank#widget", "about:srcdoc"] {
            assert_eq!(
                navigation_policy(&tauri::Url::parse(raw).unwrap()),
                (false, None)
            );
            assert!(!manager.update_load(&tab.tab_id, raw, true));
            assert!(!manager.update_load(&tab.tab_id, raw, false));
        }
        let registry = manager.registry.lock().unwrap();
        let record = registry.tabs.get(&tab.tab_id).unwrap();
        assert_eq!(record.url, original);
        assert_eq!(record.title, "Earnings results");
        assert!(!record.loading);
    }

    #[test]
    fn forbidden_navigation_reports_a_typed_reason_and_valid_redirects_update_the_page() {
        for (raw, expected) in [
            ("file:///tmp/report", BrowserUrlError::UnsupportedProtocol),
            ("javascript:alert(1)", BrowserUrlError::UnsupportedProtocol),
            (
                "data:text/html,report",
                BrowserUrlError::UnsupportedProtocol,
            ),
            (
                "https://user:secret@example.com/report",
                BrowserUrlError::Credentials,
            ),
        ] {
            assert_eq!(
                navigation_policy(&tauri::Url::parse(raw).unwrap()),
                (false, Some(expected))
            );
            let event = serde_json::to_value(BrowserTabEvent::NavigationBlocked {
                tab_id: "test".to_owned(),
                reason: expected,
            })
            .unwrap();
            assert!(event.get("url").is_none());
            assert!(event.get("message").is_none());
        }
        let manager = BrowserManager::new(PathBuf::from("browser-test-profile"));
        let (tab, _) = manager
            .reserve(&validated_http_url("http://example.com/start").unwrap())
            .unwrap();
        let destination = "https://example.com/report";
        assert!(manager.update_load(&tab.tab_id, destination, true));
        assert!(manager.update_load(&tab.tab_id, destination, false));
        let registry = manager.registry.lock().unwrap();
        let record = registry.tabs.get(&tab.tab_id).unwrap();
        assert_eq!(record.url, destination);
        assert!(!record.loading);
    }

    #[test]
    fn bounds_are_finite_positive_and_clamped_to_the_window() {
        let bounds = BrowserBounds {
            x: 900.0,
            y: 700.0,
            width: 500.0,
            height: 500.0,
        }
        .constrained(1_000.0, 800.0)
        .unwrap();
        assert_eq!((bounds.width, bounds.height), (100.0, 100.0));
        assert!(BrowserBounds {
            x: f64::NAN,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        }
        .constrained(100.0, 100.0)
        .is_err());
    }

    #[test]
    fn main_capability_is_scoped_to_the_local_webview() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../../capabilities/default.json")).unwrap();
        assert_eq!(capability["webviews"], serde_json::json!(["main"]));
        assert!(capability.get("windows").is_none());
    }

    #[test]
    fn registry_enforces_tab_ids_and_the_global_webview_limit() {
        let manager = BrowserManager::new(PathBuf::from("browser-test-profile"));
        let url = validated_http_url("https://example.com").unwrap();
        let mut tab_ids = Vec::new();
        for _ in 0..MAX_BROWSER_TABS {
            tab_ids.push(manager.reserve(&url).unwrap().0.tab_id);
        }
        assert!(manager.reserve(&url).is_err());
        assert!(manager.label("not-a-uuid").is_err());

        manager.remove(&tab_ids[0]).unwrap().unwrap();
        assert!(manager.reserve(&url).is_ok());
        assert_eq!(manager.reset().unwrap().len(), MAX_BROWSER_TABS);
    }

    #[test]
    fn fresh_manager_starts_without_tabs_or_reaper() {
        let manager = BrowserManager::new(PathBuf::from("browser-test-profile"));
        assert!(!manager.has_reaper());
        assert!(manager.registry.lock().unwrap().tabs.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn idle_reaper_destroys_hidden_tabs_after_ttl_without_disturbing_visible_tabs() {
        let manager =
            BrowserManager::with_idle_ttl(PathBuf::from("profile"), Duration::from_millis(50));
        let closed = Arc::new(Mutex::new(Vec::<String>::new()));
        let spawn_reaper = || {
            let closed = closed.clone();
            manager.ensure_reaper_with_closer(move |record| {
                let closed = closed.clone();
                async move {
                    closed.lock().unwrap().push(record.label);
                }
            });
        };

        let url = validated_http_url("https://example.com").unwrap();
        let (hidden_tab, _) = manager.reserve(&url).unwrap();
        let (visible_tab, _) = manager.reserve(&url).unwrap();
        let now = tokio::time::Instant::now();

        assert!(manager.mark_visibility(&hidden_tab.tab_id, false, now));
        assert!(manager.mark_visibility(&visible_tab.tab_id, true, now));
        spawn_reaper();
        assert!(manager.has_reaper());

        // Repeated hidden updates must not postpone the original idle deadline.
        tokio::time::advance(Duration::from_millis(30)).await;
        assert!(manager.mark_visibility(
            &hidden_tab.tab_id,
            false,
            now + Duration::from_millis(30)
        ));
        tokio::task::yield_now().await;
        assert!(closed.lock().unwrap().is_empty());

        // Advancing the remaining 20ms reaps the hidden tab and exits the reaper because the remaining tab is visible.
        tokio::time::advance(Duration::from_millis(20)).await;
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        assert_eq!(
            closed.lock().unwrap().as_slice(),
            &[format!("browser-{}", hidden_tab.tab_id)]
        );
        assert!(manager.label(&hidden_tab.tab_id).is_err());
        assert!(manager.label(&visible_tab.tab_id).is_ok());
        assert!(!manager.has_reaper());

        // Even far past TTL, the visible tab remains alive.
        tokio::time::advance(Duration::from_secs(600)).await;
        assert!(manager.label(&visible_tab.tab_id).is_ok());

        // Showing a hidden tab before TTL cancels reaping and lets the reaper exit cleanly.
        assert!(manager.mark_visibility(&visible_tab.tab_id, false, tokio::time::Instant::now()));
        spawn_reaper();
        assert!(manager.has_reaper());
        tokio::time::advance(Duration::from_millis(25)).await;
        assert!(manager.mark_visibility(&visible_tab.tab_id, true, tokio::time::Instant::now()));
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        assert!(!manager.has_reaper());
        assert!(manager.label(&visible_tab.tab_id).is_ok());
        assert_eq!(closed.lock().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn browser_manager_shutdown_stops_sleeping_reaper_immediately() {
        let manager =
            BrowserManager::with_idle_ttl(PathBuf::from("profile"), Duration::from_secs(600));
        let url = validated_http_url("https://example.com").unwrap();
        let (tab, _) = manager.reserve(&url).unwrap();
        assert!(manager.mark_visibility(&tab.tab_id, false, tokio::time::Instant::now()));
        manager.ensure_reaper_with_closer(|_| async {});
        assert!(manager.has_reaper());

        tokio::time::timeout(Duration::from_millis(50), manager.shutdown())
            .await
            .expect("shutdown stopped sleeping browser reaper promptly");
        assert!(!manager.has_reaper());
    }

    #[tokio::test(start_paused = true)]
    async fn remounted_panel_show_keeps_native_tab_visible_past_idle_ttl() {
        let manager = BrowserManager::new(PathBuf::from("profile"));
        let url = validated_http_url("https://example.com").unwrap();
        let (tab, _) = manager.reserve(&url).unwrap();
        let now = tokio::time::Instant::now();
        assert!(manager.mark_visibility(&tab.tab_id, true, now));
        let native_visible = std::cell::Cell::new(true);
        let (finish_hide, hide_finished) = tokio::sync::oneshot::channel();

        // Chat A leaves for B. The native child is hidden, but the hide command
        // has yet to commit its registry update.
        let mut hide = std::pin::pin!(manager.set_bounds(
            &tab.tab_id,
            false,
            async |_| {
                native_visible.set(false);
                hide_finished.await.unwrap();
                Ok(())
            },
            || {},
        ));
        tokio::select! {
            biased;
            result = &mut hide => panic!("hide completed before release: {result:?}"),
            () = std::future::ready(()) => {}
        }
        assert!(!native_visible.get());

        // Chat A remounts and asks to show the same native child.
        let mut show = std::pin::pin!(manager.set_bounds(
            &tab.tab_id,
            true,
            async |_| {
                native_visible.set(true);
                Ok(())
            },
            || {},
        ));
        let early_show = tokio::select! {
            biased;
            result = &mut show => Some(result),
            () = std::future::ready(()) => None,
        };
        finish_hide.send(()).unwrap();
        hide.await.unwrap();
        let overlapped = early_show.is_some();
        match early_show {
            Some(result) => result.unwrap(),
            None => show.await.unwrap(),
        }

        assert!(native_visible.get());
        let ttl = DEFAULT_HIDDEN_TAB_IDLE_TTL;
        let mut registry = manager.registry.lock().unwrap();
        assert!(registry.take_expired_hidden(ttl, now + ttl).is_empty());
        let record = &registry.tabs[&tab.tab_id];
        assert!(record.visible);
        assert!(record.hidden_since.is_none());
        assert!(!overlapped);
    }

    #[tokio::test(start_paused = true)]
    async fn set_bounds_show_races_atomically_with_reaping_and_removal() {
        let manager =
            BrowserManager::with_idle_ttl(PathBuf::from("profile"), Duration::from_millis(50));
        let url = validated_http_url("https://example.com").unwrap();
        let (tab, _) = manager.reserve(&url).unwrap();
        let now = tokio::time::Instant::now();
        assert!(manager.mark_visibility(&tab.tab_id, false, now));
        manager.ensure_reaper_with_closer(|_| async {});

        // Winning show before the TTL expires claims visibility atomically so the
        // reaper cannot evict the tab while native set_bounds/show runs.
        let transition = manager
            .begin_set_bounds(&tab.tab_id, true)
            .expect("tab is still alive before TTL");
        tokio::time::advance(Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        assert!(manager.label(&tab.tab_id).is_ok());
        assert!(!manager.has_reaper());

        // Rolling back a failed show restores the hidden state and reaper deadline.
        assert!(manager
            .finish_set_bounds(transition, false, tokio::time::Instant::now())
            .unwrap());
        manager.ensure_reaper_with_closer(|_| async {});
        assert!(manager.has_reaper());

        // Once the reaper evicts the tab, showing it returns not_found instead of Ok.
        tokio::time::advance(Duration::from_millis(10)).await;
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        let err = match manager.begin_set_bounds(&tab.tab_id, true) {
            Err(err) => err,
            Ok(_) => panic!("reaped tab must reject set_bounds/show"),
        };
        assert_eq!(err.code.as_str(), "not_found");

        // Concurrent removal/reset between begin_set_bounds and finish_set_bounds fails closed.
        for visible in [true, false] {
            let (tab_removed, _) = manager.reserve(&url).unwrap();
            let in_flight = manager
                .begin_set_bounds(&tab_removed.tab_id, visible)
                .unwrap();
            let _ = manager.reset().unwrap();
            let err = manager
                .finish_set_bounds(in_flight, true, tokio::time::Instant::now())
                .unwrap_err();
            assert_eq!(err.code.as_str(), "not_found");
        }
    }
}
