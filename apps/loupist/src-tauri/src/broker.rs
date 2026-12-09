pub(crate) mod tool_class;
pub(crate) mod tools;

use async_trait::async_trait;
use futures_util::{stream::FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    future::Future,
    io,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use thiserror::Error;
#[cfg(windows)]
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
#[cfg(unix)]
use tokio::net::UnixListener;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{watch, OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, LocalFree, HANDLE},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

const KEYCHAIN_UNAVAILABLE_MESSAGE: &str = if cfg!(windows) {
    "Loupist could not read the saved key for this connection from Windows Credential Manager."
} else {
    "macOS did not release the saved key for this connection. It may be showing the user a permission prompt, or the keychain is locked."
};

const PROTOCOL: &str = "loupist-tool/1";
// Memory proposals may contain up to 2 MiB of Markdown. Keep framing headroom
// for typed target metadata and JSON escaping.
const MAX_FRAME_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_MEMORY_PROPOSALS: u8 = 8;
// A multi-company comparison can retain several primary sources per company.
// Keep retention bounded without exhausting it after the first company.
pub const MAX_CHAT_TURN_SOURCES: u8 = 64;
pub const MAX_CHAT_TURN_FILINGS: u8 = 8;
/// Setup cards a reply can show: one per connection the user asked about,
/// with room for a wrong guess.
pub const MAX_CHAT_TURN_CONNECTION_SETUPS: u8 = 3;
/// Questions a reply can ask the user with `ask_user`.
pub const MAX_CHAT_TURN_QUESTIONS: u8 = 2;
const MAX_CONCURRENT_CONNECTIONS: usize = 64;
const RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const DELIVERY_ACK_TIMEOUT: Duration = Duration::from_secs(10);
// Authentication follows receipt of the complete first frame, up to 5 MiB.
const AUTHENTICATION_READ_TIMEOUT: Duration = Duration::from_secs(2);

type SharedTransactionCardinality = Arc<StdMutex<TransactionCardinality>>;
type ConnectionFuture = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;

#[cfg(windows)]
struct WindowsPipeSecurity {
    descriptor: *mut std::ffi::c_void,
}

#[cfg(windows)]
// The descriptor is immutable after construction and LocalFree permits the
// owning allocation to be released from any thread.
unsafe impl Send for WindowsPipeSecurity {}

#[cfg(windows)]
impl WindowsPipeSecurity {
    fn current_user_and_system() -> io::Result<Self> {
        let user_sid = current_user_sid_string()?;
        let sddl = format!("D:P(A;;GA;;;SY)(A;;GA;;;{user_sid})");
        let encoded = sddl.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        let mut descriptor = std::ptr::null_mut();
        // SAFETY: `encoded` is a live, NUL-terminated SDDL string and the output
        // receives one LocalAlloc-owned self-relative security descriptor.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                encoded.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { descriptor })
    }
}

#[cfg(windows)]
impl Drop for WindowsPipeSecurity {
    fn drop(&mut self) {
        // SAFETY: the conversion API returned this LocalAlloc allocation and
        // this value is its unique owner.
        unsafe { LocalFree(self.descriptor) };
    }
}

#[cfg(windows)]
pub(crate) fn current_user_sid_string() -> io::Result<String> {
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: the pseudo process handle is always valid and `token` is writable.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let result = (|| {
        let mut needed = 0_u32;
        // The first call intentionally discovers the required buffer size.
        unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed) };
        if needed < std::mem::size_of::<TOKEN_USER>() as u32 {
            return Err(io::Error::last_os_error());
        }
        let words = (needed as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buffer = vec![0_usize; words];
        if unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: GetTokenInformation initialized a suitably aligned TOKEN_USER
        // and its SID remains backed by `buffer` for this conversion call.
        let sid = unsafe { (*(buffer.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        let mut sid_text = std::ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut sid_text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let converted = (|| {
            let mut length = 0_usize;
            // SID strings are bounded by the SID format; retain a defensive cap
            // before creating the borrowed UTF-16 slice.
            while length <= 256 && unsafe { *sid_text.add(length) } != 0 {
                length += 1;
            }
            if length > 256 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "current user SID string is invalid",
                ));
            }
            // SAFETY: the conversion API returned at least `length + 1` UTF-16
            // units ending in NUL.
            String::from_utf16(unsafe { std::slice::from_raw_parts(sid_text, length) })
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "SID is not UTF-16"))
        })();
        // SAFETY: ConvertSidToStringSidW allocated this string with LocalAlloc.
        unsafe { LocalFree(sid_text.cast()) };
        converted
    })();
    // SAFETY: OpenProcessToken returned this uniquely owned handle.
    unsafe { CloseHandle(token) };
    result
}

#[cfg(windows)]
fn create_windows_pipe_server(
    path: &PathBuf,
    first: bool,
    security: &WindowsPipeSecurity,
) -> io::Result<NamedPipeServer> {
    let mut attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: security.descriptor,
        bInheritHandle: 0,
    };
    let mut options = ServerOptions::new();
    options
        .first_pipe_instance(first)
        .reject_remote_clients(true);
    // Keep Tokio's Win32 `PIPE_UNLIMITED_INSTANCES` default. Each accepted
    // connection remains backed by an OS-accounted pipe handle, while the
    // broker does not make long-running independent tool calls wait behind an
    // arbitrary four-handler ceiling.
    // SAFETY: `attributes` and its immutable descriptor remain live throughout
    // CreateNamedPipeW; Windows copies the security descriptor into the object.
    unsafe {
        options.create_with_security_attributes_raw(
            path,
            (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
        )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ToolPolicy {
    pub loupist_id: String,
    pub session_id: String,
    pub use_memory: bool,
    pub propose_memory_updates: bool,
    #[serde(default = "default_memory_proposal_budget")]
    pub memory_proposal_budget: u8,
    #[serde(default)]
    pub as_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_currency: Option<String>,
}

const fn default_memory_proposal_budget() -> u8 {
    1
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolMethod {
    NativeAuthorize,
    NativeDeliveredText,
    AttentionList,
    AttentionResolve,
    AttentionDismiss,
    ScheduleList,
    ScheduleRead,
    ScheduleCreate,
    LearningProgramSave,
    LearningHandoff,
    ScheduleHandoff,
    ScheduleQuiet,
    ScheduleUpdate,
    ScheduleSetStatus,
    ScheduleDelete,
    ScheduleRunNow,
    ScheduleStop,
    TriggerSave,
    ResearchOpen,
    BotMemory,
    ChatHistory,
    InterfaceLabels,
    DatasetDescribe,
    DatasetQuery,
    DatasetExport,
    DatasetImport,
    Calculate,

    WorldbankSeries,
    DefillamaRead,
    KrxDailyQuote,
    KisOperationSearch,
    KisSymbolLookup,
    KisDividendCalendar,
    KisRead,
    DartFinancials,
    DartFilingSearch,
    DartFilingRead,
    DartCompanyLookup,
    DartMajorReport,
    DartOwnership,
    DartDividends,
    DartReportItems,
    McpConnect,
    McpCall,
    RunResultsList,
    WebSearch,
    WebFetch,
    SourceSave,
    WorldSearch,
    WorldRead,
    WorldChanges,
    NoteSave,
    JournalSave,
    JournalReview,
    PrincipleSave,
    LensFile,
    WorldSchemaUpdate,
    LoupistSetup,
    ConnectionSetup,
    AskUser,
    BotOffer,
    AskLater,
    LensSearch,
    LensRead,
    WorldJob,
    ConversationMemory,
    AssetPageRead,
    AssetLookup,
    PriceReadSave,
    FxRate,
    ThesisUpdate,
    ArtifactList,
    ArtifactRead,
    ArtifactPublish,
    ChartQuery,
    ChartPublish,
    GridPublish,
    WorkspaceCapture,
    PastedCapture,
    #[serde(rename = "run_python")]
    PythonRun,
    ScriptSave,
    ScriptList,
    ScriptRead,
}

impl ToolMethod {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        // Native and MCP administration are host-only; model-facing routes come from
        // the shared catalog, never from client-supplied schemas or aliases.
        match value {
            "native.authorize" => Some(Self::NativeAuthorize),
            "native.delivered_text" => Some(Self::NativeDeliveredText),
            "mcp.connect" => Some(Self::McpConnect),
            "mcp.call" => Some(Self::McpCall),
            "python.run" => Some(Self::PythonRun),
            _ => crate::broker::tools::TOOL_CATALOG
                .tools
                .iter()
                .find(|tool| tool.method.as_deref() == Some(value))
                .and_then(|tool| serde_json::from_value(serde_json::json!(tool.name)).ok()),
        }
    }

    fn permission(self) -> crate::broker::tools::ToolPermission {
        use crate::broker::tools::{ToolPermission, TOOL_CATALOG};
        if matches!(
            self,
            Self::NativeAuthorize
                | Self::NativeDeliveredText
                | Self::McpConnect
                | Self::McpCall
                | Self::PythonRun
        ) {
            return ToolPermission::Always;
        }
        let name = serde_json::to_value(self).expect("tool name serializes");
        TOOL_CATALOG
            .tools
            .iter()
            .find(|tool| name.as_str() == Some(tool.name.as_str()))
            .expect("broker method must have a tool contract")
            .permission
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::NativeAuthorize => "native.authorize",
            Self::NativeDeliveredText => "native.delivered_text",
            Self::McpConnect => "mcp.connect",
            Self::McpCall => "mcp.call",
            Self::PythonRun => "python.run",
            other => {
                let name = serde_json::to_value(other).expect("tool name serializes");
                crate::broker::tools::TOOL_CATALOG
                    .tools
                    .iter()
                    .find(|tool| name.as_str() == Some(tool.name.as_str()))
                    .map_or("unknown", |tool| tool.name.as_str())
            }
        }
    }
}

#[derive(Debug, Error)]
pub enum BrokerError {
    #[error("{}", crate::custom_connections::taint::OUTBOUND_REFUSAL)]
    OutboundPaused,
    #[error("{}", crate::custom_connections::taint::untrusted_text_refusal())]
    UntrustedTextPaused,
    #[error("This path is protected and is not touched.")]
    ProtectedPath,
    #[error("This path is outside the Loupist folder, which native tools never read or write.")]
    OutsideWorkspace,
    #[error("This custom tool needs your approval in Connections before it can run.")]
    CustomApprovalRequired {
        connection_id: String,
        tool_name: String,
    },
    #[error("{}", .cause.message())]
    CustomApprovalRefused {
        connection_id: String,
        tool_name: String,
        cause: CustomApprovalRefusal,
    },
    /// `next` comes from the provider that approves services separately.
    #[error("{provider} needs approval for {}", .services.join(", "))]
    ProviderApprovalRequired {
        provider: String,
        services: Vec<String>,
        next: std::borrow::Cow<'static, str>,
    },
    #[error("tool broker I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("This tool is not available in this run. Use another tool or name the gap.")]
    MethodDenied,
    #[error("Memory is off for this Chat, so this was not read. Answer without it and say so.")]
    MemoryDisabled,
    #[error(
        "Saving is off for this Chat, so this was not saved. Say so; do not promise to remember."
    )]
    ProposalDisabled,
    #[error("This reply read a connection the user marked Don't save, so nothing from this reply is saved. Say it was not saved and why.")]
    ConnectionDontSave,
    #[error("request: the tool request is malformed.")]
    Malformed,
    #[error("That waiting item already changed.")]
    Conflict,
    #[error("{message}", message = if .field.is_empty() { .expected.clone() } else { format!("{}: {}", .field, .expected) })]
    InvalidArguments { field: String, expected: String },
    #[error("This research request key already belongs to another hand-off. Use the original arguments to retry or a distinct key for a new session.")]
    ResearchRequestConflict,
    #[error("A Bot reply can open at most {limit} distinct research sessions.")]
    ResearchHandoffLimit { limit: usize },
    #[error("{source}")]
    WithNext {
        source: Box<BrokerError>,
        next: std::borrow::Cow<'static, str>,
    },
    #[error("{0}")]
    WithAttentionNext(Box<BrokerError>),
    #[error("{source}")]
    WithReason {
        source: Box<BrokerError>,
        reason: BrokerRefusalReason,
    },
    #[error("tool broker authentication failed")]
    Authentication,
    #[error("tool frame exceeded the size limit")]
    FrameTooLarge,
    #[error("tool execution failed: {0}")]
    Execution(String),
    #[error("Python execution timed out while waiting for another run")]
    PythonWorkerBusy,
    #[error("No data was returned for this request.")]
    EmptyResult,
    #[error("{}", result_too_large_message(.bytes, .limit_bytes))]
    ResultTooLarge {
        bytes: Option<u64>,
        limit_bytes: Option<u64>,
    },
    /// A provider read failed for a reason the model can act on. The vendor's
    /// mapping writes `message` and `next`; `kind` is the error code.
    #[error("{message}")]
    ProviderFailure {
        kind: ProviderFailureKind,
        message: String,
        retry_after: Option<u64>,
        next: std::borrow::Cow<'static, str>,
    },
    #[error("{0}")]
    SecContactRequired(&'static str),
    #[error("The saved key for this connection is being changed right now, so it was not read.")]
    KeychainBusy,
    #[error("{}", KEYCHAIN_UNAVAILABLE_MESSAGE)]
    KeychainUnavailable,
    #[error(
        "{}",
        if cfg!(windows) {
            "This connection's saved key needs the user's permission in Windows Credential Manager first."
        } else {
            "This connection's saved key needs the user's permission in macOS first."
        }
    )]
    KeychainPermissionRequired,
    /// The read never reached its server (DNS, connect or no route). One host
    /// failing does not prove the device is offline, so the text names it.
    #[error("{0} could not be reached; the network or this provider may be unavailable")]
    Offline(String),
    #[error("{tool} has reached its limit of {limit} per reply. Do not call it again in this reply; other tools still work.")]
    BudgetExceeded { tool: String, limit: u8 },
    #[error("{}", format!("This turn has reached its limit of {} documents, charts or tables, so this one was not published.", .limit))]
    ArtifactLimit { limit: usize },
    /// A `lens_file` fact section states an amount its cited evidence prints
    /// at another power of ten or with the other sign. Nothing was staged.
    #[error("{field}: {}", figure_differs_message(.figures))]
    FigureDiffers {
        field: String,
        /// Each (stated amount, the cited one it differs from).
        figures: Vec<(String, String)>,
    },
}

fn figure_differs_message(figures: &[(String, String)]) -> String {
    let pairs = figures
        .iter()
        .map(|(stated, cited)| format!("{stated} where the evidence it cites states {cited}"))
        .collect::<Vec<_>>()
        .join("; ");
    format!("figure_differs: this fact section states {pairs}. Nothing in this call was filed: write each amount as its evidence states it, or cite the evidence that states it, and call again")
}

/// Bytes as MiB, whole when exact ("32 MiB", "54.5 MiB").
fn mebibytes(bytes: u64) -> String {
    let mib = bytes as f64 / (1024.0 * 1024.0);
    if bytes.is_multiple_of(1024 * 1024) {
        format!("{mib:.0} MiB")
    } else {
        format!("{mib:.1} MiB")
    }
}

fn result_too_large_message(bytes: &Option<u64>, limit_bytes: &Option<u64>) -> String {
    let limit = limit_bytes.map_or_else(
        || "what one result can carry".to_owned(),
        |limit| format!("the {} one result can carry", mebibytes(limit)),
    );
    match bytes {
        Some(bytes) => format!(
            "The reply to this valid request was {}, more than {limit}, so it was not delivered",
            mebibytes(*bytes)
        ),
        None => format!(
            "The reply to this valid request was larger than {limit}, so it was not delivered"
        ),
    }
}

/// The next step for a reply too large to deliver, from any source.
pub(crate) const RESULT_TOO_LARGE_NEXT: &str = "Ask for less: a shorter date range or a narrower selection, such as one table, one series or one symbol. If this source cannot return less, use another source or say the data is too large to read here. Do not repeat the identical call.";

/// Why a provider read failed, as the tool error's `code`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProviderFailureKind {
    /// No answer within the request's time limit.
    Timeout,
    /// The provider refused the saved key.
    CredentialRejected,
    /// A bearer token was rejected after the permitted renewal attempt.
    TokenRejected,
    /// The provider's request limit for this key was reached.
    RateLimited,
    /// The provider is stopped, for example for maintenance.
    Unavailable,
    /// Data the read needs is still being prepared; the same call can succeed shortly.
    Preparing,
}

impl ProviderFailureKind {
    fn code(self) -> &'static str {
        match self {
            Self::Timeout => "provider_timeout",
            Self::CredentialRejected => "credential_rejected",
            Self::TokenRejected => "token_rejected",
            Self::RateLimited => "rate_limited",
            Self::Unavailable => "provider_unavailable",
            Self::Preparing => "provider_preparing",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CustomApprovalRefusal {
    Declined,
    TimedOut,
    Unattended,
}

impl CustomApprovalRefusal {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Declined => "The user declined this tool for now. Do not call it again in this reply; continue without it and say what is missing.",
            Self::TimedOut => "Nobody answered the approval card. Do not call it again in this reply.",
            Self::Unattended => "This custom tool has no standing approval, so an unattended run cannot use it.",
        }
    }

    fn reason(self) -> &'static str {
        match self {
            Self::Declined => "declined",
            Self::TimedOut => "timed_out",
            Self::Unattended => "blocked_unattended",
        }
    }
}

/// A refusal that carries a more specific host code than its wire error.
#[derive(Clone, Debug)]
pub enum BrokerRefusalReason {
    Command(crate::app::CommandErrorCode),
    BelowSourceCallLimit,
}

impl BrokerRefusalReason {
    fn code(&self) -> Option<&str> {
        match self {
            Self::Command(crate::app::CommandErrorCode::Unlisted(_)) => None,
            Self::Command(code) => Some(code.as_str()),
            Self::BelowSourceCallLimit => {
                Some(crate::commands::configuration::BELOW_SOURCE_CALL_LIMIT)
            }
        }
    }
}

impl BrokerError {
    pub(crate) fn invalid(field: impl Into<String>, expected: impl Into<String>) -> Self {
        Self::InvalidArguments {
            field: field.into(),
            expected: expected.into(),
        }
    }

    pub(crate) fn invalid_interface_labels() -> Self {
        Self::invalid(
            "interface_labels",
            "Pass only keys, an array of 1 to 7 distinct label keys from the tool definition.",
        )
    }

    pub(crate) fn with_next(self, next: impl Into<std::borrow::Cow<'static, str>>) -> Self {
        Self::WithNext {
            source: Box::new(self),
            next: next.into(),
        }
    }

    pub(crate) fn with_reason(self, reason: BrokerRefusalReason) -> Self {
        Self::WithReason {
            source: Box::new(self),
            reason,
        }
    }

    pub(crate) fn with_attention_next(self) -> Self {
        Self::WithAttentionNext(Box::new(self))
    }

    pub(crate) fn trace_reason(&self) -> &str {
        match self {
            Self::WithReason { source, reason } => {
                reason.code().unwrap_or_else(|| source.trace_reason())
            }
            Self::WithNext { source, .. } | Self::WithAttentionNext(source) => {
                source.trace_reason()
            }
            Self::ConnectionDontSave => "connection_dont_save",
            Self::ProviderApprovalRequired { .. } => "provider_service_approval",
            Self::CustomApprovalRefused { cause, .. } => cause.reason(),
            Self::PythonWorkerBusy => "python_worker_busy",
            error => error_code(error),
        }
    }
}

#[async_trait]
pub trait ToolExecutor: Send + Sync + 'static {
    fn enforce_turn_policy(&self, _method: ToolMethod, _params: &Value) -> Result<(), BrokerError> {
        Ok(())
    }

    fn tool_trace(&self) -> Option<Arc<ToolTraceCapture>> {
        None
    }

    async fn execute(
        &self,
        policy: &ToolPolicy,
        method: ToolMethod,
        params: Value,
    ) -> Result<Value, BrokerError>;

    async fn execute_for_delivery(
        &self,
        policy: &ToolPolicy,
        method: ToolMethod,
        params: Value,
        _delivery_id: &str,
    ) -> Result<Value, BrokerError> {
        self.execute(policy, method, params).await
    }

    /// `call_id` is the model tool-call id. It stays outside tool params so a
    /// schema that rejects unknown fields is unchanged. The default ignores it.
    async fn execute_attributed(
        &self,
        policy: &ToolPolicy,
        method: ToolMethod,
        params: Value,
        delivery_id: &str,
        _call_id: Option<String>,
    ) -> Result<Value, BrokerError> {
        self.execute_for_delivery(policy, method, params, delivery_id)
            .await
    }

    async fn commit_delivery(
        &self,
        _policy: &ToolPolicy,
        _delivery_id: &str,
    ) -> Result<(), BrokerError> {
        Ok(())
    }

    async fn discard_delivery(&self, _policy: &ToolPolicy, _delivery_id: &str) {}
}

#[derive(Deserialize)]
struct BrokerRequest {
    protocol: String,
    id: String,
    token: String,
    method: String,
    params: Value,
    #[serde(default)]
    call_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BrokerDeliveryAck {
    protocol: String,
    id: String,
    delivered: bool,
}

#[derive(Serialize)]
struct BrokerCommitBarrier<'a> {
    protocol: &'static str,
    id: &'a str,
    committed: bool,
}

#[derive(Serialize)]
struct BrokerResponse {
    protocol: &'static str,
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

struct BoundedJsonBuffer {
    bytes: Vec<u8>,
    limit: usize,
    overflowed: bool,
}

impl BoundedJsonBuffer {
    fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::with_capacity(limit.min(64 * 1024)),
            limit,
            overflowed: false,
        }
    }
}

impl io::Write for BoundedJsonBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self
            .bytes
            .len()
            .checked_add(bytes.len())
            .is_none_or(|size| size > self.limit)
        {
            self.overflowed = true;
            return Err(io::Error::other("bounded broker frame exceeded"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub struct ToolBrokerHandle {
    pub socket_path: PathBuf,
    token: String,
    shutdown: Option<watch::Sender<bool>>,
    task: Option<JoinHandle<Result<(), BrokerError>>>,
}

#[derive(Debug, Default)]
struct TransactionCardinality {
    journals: u8,
    evidence_creations: u8,
    proposals: u8,
    schema_updates: u8,
    setups: u8,
    connection_setups: u8,
    questions: u8,
    filings: u8,
}

impl TransactionCardinality {
    fn consume(&mut self, method: ToolMethod, policy: &ToolPolicy) -> Result<(), BrokerError> {
        match method {
            ToolMethod::NoteSave if self.journals >= 1 => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: 1,
                });
            }
            ToolMethod::SourceSave if self.evidence_creations >= MAX_CHAT_TURN_SOURCES => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: MAX_CHAT_TURN_SOURCES,
                });
            }
            ToolMethod::PrincipleSave if self.proposals >= policy.memory_proposal_budget => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: policy.memory_proposal_budget,
                });
            }
            ToolMethod::WorldSchemaUpdate if self.schema_updates >= 1 => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: 1,
                });
            }
            ToolMethod::LoupistSetup if self.setups >= 1 => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: 1,
                });
            }
            ToolMethod::ConnectionSetup
                if self.connection_setups >= MAX_CHAT_TURN_CONNECTION_SETUPS =>
            {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: MAX_CHAT_TURN_CONNECTION_SETUPS,
                });
            }
            ToolMethod::AskUser if self.questions >= MAX_CHAT_TURN_QUESTIONS => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: MAX_CHAT_TURN_QUESTIONS,
                });
            }
            ToolMethod::LensFile if self.filings >= MAX_CHAT_TURN_FILINGS => {
                return Err(BrokerError::BudgetExceeded {
                    tool: method.tool_name(),
                    limit: MAX_CHAT_TURN_FILINGS,
                });
            }
            _ => {}
        }
        match method {
            ToolMethod::WorldSchemaUpdate => self.schema_updates += 1,
            ToolMethod::LoupistSetup => self.setups += 1,
            ToolMethod::ConnectionSetup => self.connection_setups += 1,
            ToolMethod::AskUser => self.questions += 1,
            ToolMethod::LensFile => self.filings += 1,
            ToolMethod::NoteSave => self.journals += 1,
            ToolMethod::SourceSave => self.evidence_creations += 1,
            ToolMethod::PrincipleSave => self.proposals += 1,
            _ => {}
        }
        Ok(())
    }

    fn rollback(&mut self, method: ToolMethod) {
        match method {
            ToolMethod::NoteSave => self.journals = self.journals.saturating_sub(1),
            ToolMethod::SourceSave => {
                self.evidence_creations = self.evidence_creations.saturating_sub(1)
            }
            ToolMethod::PrincipleSave => self.proposals = self.proposals.saturating_sub(1),
            ToolMethod::WorldSchemaUpdate => {
                self.schema_updates = self.schema_updates.saturating_sub(1)
            }
            ToolMethod::LoupistSetup => self.setups = self.setups.saturating_sub(1),
            ToolMethod::ConnectionSetup => {
                self.connection_setups = self.connection_setups.saturating_sub(1)
            }
            ToolMethod::AskUser => self.questions = self.questions.saturating_sub(1),
            ToolMethod::LensFile => self.filings = self.filings.saturating_sub(1),
            _ => {}
        }
    }
}

#[derive(Debug)]
struct TransactionReservation {
    cardinality: SharedTransactionCardinality,
    method: ToolMethod,
    committed: bool,
}

#[derive(Debug)]
struct ExecutedRequest {
    id: String,
    result: Value,
    method: ToolMethod,
    reservation: TransactionReservation,
}

impl TransactionReservation {
    fn reserve(
        cardinality: SharedTransactionCardinality,
        method: ToolMethod,
        policy: &ToolPolicy,
    ) -> Result<Self, BrokerError> {
        cardinality
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .consume(method, policy)?;
        Ok(Self {
            cardinality,
            method,
            committed: false,
        })
    }

    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for TransactionReservation {
    fn drop(&mut self) {
        if !self.committed {
            self.cardinality
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .rollback(self.method);
        }
    }
}

impl ToolBrokerHandle {
    pub fn token(&self) -> &str {
        &self.token
    }

    pub async fn shutdown(mut self) -> Result<(), BrokerError> {
        #[cfg(feature = "e2e")]
        eprintln!("Loupist E2E broker explicit shutdown requested");
        if let Some(shutdown) = self.shutdown.take() {
            shutdown.send_replace(true);
        }
        let task_result = if let Some(mut task) = self.task.take() {
            match timeout(Duration::from_secs(2), &mut task).await {
                Ok(Ok(result)) => result,
                Ok(Err(error)) => Err(BrokerError::Io(io::Error::other(format!(
                    "tool broker task failed: {error}"
                )))),
                Err(_) => {
                    // Connection handlers are owned as futures inside this task.
                    // A cooperative abort drops all in-flight tool futures.
                    // A tool poll that is itself blocked must not extend this wait.
                    task.abort();
                    let _ = timeout(Duration::from_secs(2), &mut task).await;
                    Err(BrokerError::Io(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "tool broker task did not drain after shutdown",
                    )))
                }
            }
        } else {
            Ok(())
        };
        let endpoint_result = remove_broker_endpoint(&self.socket_path);
        task_result?;
        endpoint_result
    }
}

impl Drop for ToolBrokerHandle {
    fn drop(&mut self) {
        #[cfg(feature = "e2e")]
        eprintln!("Loupist E2E broker handle dropped");
        if let Some(shutdown) = self.shutdown.take() {
            shutdown.send_replace(true);
        }
        if let Some(mut task) = self.task.take() {
            let socket_path = self.socket_path.clone();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    if timeout(Duration::from_secs(2), &mut task).await.is_err() {
                        task.abort();
                        let _ = timeout(Duration::from_secs(2), &mut task).await;
                    }
                    let _ = remove_broker_endpoint(&socket_path);
                });
            } else {
                task.abort();
                let _ = remove_broker_endpoint(&socket_path);
            }
            return;
        }
        let _ = remove_broker_endpoint(&self.socket_path);
    }
}

#[cfg(unix)]
fn remove_broker_endpoint(endpoint: &PathBuf) -> Result<(), BrokerError> {
    match std::fs::remove_file(endpoint) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(BrokerError::Io(error)),
    }
}

#[cfg(windows)]
fn remove_broker_endpoint(_endpoint: &PathBuf) -> Result<(), BrokerError> {
    // Named pipes disappear when their final server handle closes.
    Ok(())
}

/// Resolves a run-scoped broker endpoint for the current platform.
///
/// Unix uses the caller-provided filesystem path. Windows named pipes live in
/// a separate namespace, so a stable digest keeps the endpoint short and free
/// of user-controlled separators. The returned path must be passed unchanged
/// both to [`start_tool_broker`] and to the Pi environment.
pub fn tool_broker_endpoint(logical_path: PathBuf) -> PathBuf {
    #[cfg(unix)]
    {
        logical_path
    }
    #[cfg(windows)]
    {
        use sha2::{Digest, Sha256};

        let digest = hex::encode(Sha256::digest(logical_path.to_string_lossy().as_bytes()));
        PathBuf::from(format!(r"\\.\pipe\loupist-tool-{}", &digest[..32]))
    }
}

pub async fn start_tool_broker(
    socket_path: PathBuf,
    policy: ToolPolicy,
    executor: Arc<dyn ToolExecutor>,
) -> Result<ToolBrokerHandle, BrokerError> {
    if policy.memory_proposal_budget > MAX_MEMORY_PROPOSALS
        || (policy.propose_memory_updates && policy.memory_proposal_budget == 0)
    {
        return Err(BrokerError::Malformed);
    }
    let token = new_broker_token();
    let (shutdown, shutdown_receiver) = watch::channel(false);
    #[cfg(unix)]
    let task = {
        use std::os::unix::fs::PermissionsExt;
        if let Some(parent) = socket_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        match std::fs::symlink_metadata(&socket_path) {
            Ok(_) => {
                return Err(BrokerError::Io(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "tool broker endpoint already exists",
                )));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(BrokerError::Io(error)),
        }
        let listener = UnixListener::bind(&socket_path)?;
        std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))?;
        let server_token = token.clone();
        let task_token = server_token.clone();
        let task_shutdown = shutdown.clone();
        let mut shutdown_receiver = shutdown_receiver;
        let task = tokio::spawn(async move {
            let cardinality = Arc::new(StdMutex::new(TransactionCardinality::default()));
            let connection_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
            let policy = Arc::new(policy);
            let mut handlers = FuturesUnordered::new();
            let result = loop {
                tokio::select! {
                    biased;
                    _ = shutdown_requested(&mut shutdown_receiver) => break Ok(()),
                    _ = handlers.next(), if !handlers.is_empty() => {}
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => {
                            if let Ok(permit) = connection_slots.clone().try_acquire_owned() {
                                handlers.push(connection_handler(
                                    stream,
                                    task_token.clone(),
                                    policy.clone(),
                                    cardinality.clone(),
                                    executor.clone(),
                                    task_shutdown.subscribe(),
                                    permit,
                                ));
                            }
                        }
                        Err(error) => break Err(BrokerError::Io(error)),
                    },
                }
            };
            if result.is_err() {
                eprintln!("Loupist tool broker could not accept another connection");
            }
            task_shutdown.send_replace(true);
            drain_connection_handlers(&mut handlers).await;
            result
        });
        (server_token, task)
    };

    #[cfg(windows)]
    let task = {
        if !socket_path.to_string_lossy().starts_with(r"\\.\pipe\") {
            return Err(BrokerError::Malformed);
        }
        let security = WindowsPipeSecurity::current_user_and_system()?;
        let server = create_windows_pipe_server(&socket_path, true, &security)?;
        let server_token = token.clone();
        let task_token = server_token.clone();
        let task_path = socket_path.clone();
        let task_shutdown = shutdown.clone();
        let mut shutdown_receiver = shutdown_receiver;
        let task = tokio::spawn(async move {
            let cardinality = Arc::new(StdMutex::new(TransactionCardinality::default()));
            let connection_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
            let policy = Arc::new(policy);
            let mut handlers = FuturesUnordered::new();
            let mut server = server;
            let result = loop {
                let connected = tokio::select! {
                    biased;
                    _ = shutdown_requested(&mut shutdown_receiver) => break Ok(()),
                    _ = handlers.next(), if !handlers.is_empty() => continue,
                    connected = server.connect() => connected,
                };
                if let Err(error) = connected {
                    break Err(BrokerError::Io(error));
                }
                let next = create_windows_pipe_server(&task_path, false, &security);
                if let Ok(permit) = connection_slots.clone().try_acquire_owned() {
                    handlers.push(connection_handler(
                        server,
                        task_token.clone(),
                        policy.clone(),
                        cardinality.clone(),
                        executor.clone(),
                        task_shutdown.subscribe(),
                        permit,
                    ));
                }
                match next {
                    Ok(next) => server = next,
                    Err(error) => break Err(BrokerError::Io(error)),
                }
            };
            if result.is_err() {
                eprintln!("Loupist tool broker could not accept another connection");
            }
            task_shutdown.send_replace(true);
            drain_connection_handlers(&mut handlers).await;
            result
        });
        (server_token, task)
    };

    let (token, task) = task;

    Ok(ToolBrokerHandle {
        socket_path,
        token,
        shutdown: Some(shutdown),
        task: Some(task),
    })
}

fn connection_handler<S>(
    stream: S,
    expected_token: String,
    policy: Arc<ToolPolicy>,
    cardinality: SharedTransactionCardinality,
    executor: Arc<dyn ToolExecutor>,
    shutdown: watch::Receiver<bool>,
    _permit: OwnedSemaphorePermit,
) -> ConnectionFuture
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    Box::pin(async move {
        // Do not cancel an in-flight handler when the accept loop shuts
        // down. After the client ACKs a result, dropping the write of the
        // commit barrier makes delivery indeterminate (Pi exit 71). Hung
        // tools are still bounded by ToolBrokerHandle::shutdown's abort.
        let _ = shutdown;
        let result =
            handle_connection(stream, &expected_token, &policy, cardinality, executor).await;
        #[cfg(feature = "e2e")]
        if let Err(error) = result {
            eprintln!("Loupist E2E broker handler failed: {error}");
        }
        #[cfg(not(feature = "e2e"))]
        let _ = result;
    })
}

async fn shutdown_requested(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow_and_update() {
        return;
    }
    loop {
        if shutdown.changed().await.is_err() || *shutdown.borrow_and_update() {
            return;
        }
    }
}

async fn drain_connection_handlers(handlers: &mut FuturesUnordered<ConnectionFuture>) {
    while handlers.next().await.is_some() {}
}

async fn handle_connection<S>(
    stream: S,
    expected_token: &str,
    policy: &ToolPolicy,
    cardinality: SharedTransactionCardinality,
    executor: Arc<dyn ToolExecutor>,
) -> Result<(), BrokerError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut reader = BufReader::new(reader);
    let mut bytes = Vec::new();
    let read = timeout(
        AUTHENTICATION_READ_TIMEOUT,
        (&mut reader)
            .take((MAX_FRAME_BYTES + 1) as u64)
            .read_until(b'\n', &mut bytes),
    )
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "broker authentication timed out"))??;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(BrokerError::FrameTooLarge);
    }
    if read == 0 || bytes.last() != Some(&b'\n') {
        return Err(BrokerError::Malformed);
    }
    bytes.pop();
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    let request: BrokerRequest =
        serde_json::from_slice(&bytes).map_err(|_| BrokerError::Malformed)?;
    // Never collect the authentication token or unauthenticated requests.
    // Native-delivery reports contain file contents and are internal to Pi.
    let trace = if request.method != "native.delivered_text"
        && constant_time_eq(request.token.as_bytes(), expected_token.as_bytes())
    {
        executor.tool_trace().map(|capture| {
            let spec = crate::broker::tools::TOOL_CATALOG
                .tools
                .iter()
                .find(|tool| tool.method.as_deref() == Some(request.method.as_str()));
            let name = if request.method == "mcp.call" {
                request
                    .params
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .unwrap_or(&request.method)
            } else {
                spec.map_or(request.method.as_str(), |tool| tool.name.as_str())
            };
            let component = spec.and_then(|tool| tool.component.as_deref()).or_else(|| {
                matches!(request.method.as_str(), "mcp.call" | "mcp.connect")
                    .then(|| request.params.get("server_id").and_then(Value::as_str))
                    .flatten()
            });
            let sanitized_params = trace_params_for_method(&request.method, &request.params);
            capture.begin(
                request.call_id.as_deref(),
                name,
                component,
                Some(sanitized_params.as_ref()),
            )
        })
    } else {
        None
    };
    let delivery_id = new_broker_token();
    let execution_result = {
        let execution = execute_request(
            request,
            expected_token,
            policy,
            cardinality,
            executor.clone(),
            &delivery_id,
        );
        tokio::pin!(execution);
        tokio::select! {
            biased;
            result = &mut execution => Some(result),
            _ = wait_for_peer_disconnect(&mut reader) => None,
        }
    };
    let Some(execution_result) = execution_result else {
        executor.discard_delivery(policy, &delivery_id).await;
        return Ok(());
    };
    let (response, mut transaction, mut traced_error) = match execution_result {
        Ok(executed) => (
            BrokerResponse {
                protocol: PROTOCOL,
                id: executed.id,
                ok: true,
                result: Some(executed.result),
                error: None,
            },
            Some((executed.method, executed.reservation)),
            None,
        ),
        Err((id, error)) => {
            let body = error_body(&error);
            let traced = trace
                .as_ref()
                .map(|_| trace_error(&body, error.trace_reason()));
            (
                BrokerResponse {
                    protocol: PROTOCOL,
                    id,
                    ok: false,
                    result: None,
                    error: Some(body),
                },
                None,
                traced,
            )
        }
    };
    let response_id = response.id.clone();
    let result_bytes = response.result.as_ref().and_then(trace_result_size);
    let response_ok = response.ok;
    let (encoded, replaced) = match encode_response_or_bounded_error(response) {
        Ok(encoded) => encoded,
        Err(error) => {
            executor.discard_delivery(policy, &delivery_id).await;
            return Err(error);
        }
    };
    if replaced && trace.is_some() {
        traced_error = Some(trace_error(
            &bounded_frame_error(),
            BrokerError::FrameTooLarge.trace_reason(),
        ));
    }
    let delivered_success = response_ok && !replaced;
    if !delivered_success {
        executor.discard_delivery(policy, &delivery_id).await;
        transaction.take();
    }
    if let Some(trace) = trace {
        trace.finish(traced_error, result_bytes);
    }
    if let Err(error) = write_response(&mut writer, &encoded).await {
        if delivered_success {
            executor.discard_delivery(policy, &delivery_id).await;
        }
        return Err(error);
    }
    if let Err(error) = read_delivery_ack(&mut reader, &response_id).await {
        if delivered_success {
            executor.discard_delivery(policy, &delivery_id).await;
        }
        return Err(error);
    }
    if let Some((_, reservation)) = transaction {
        if let Err(error) = executor.commit_delivery(policy, &delivery_id).await {
            executor.discard_delivery(policy, &delivery_id).await;
            return Err(error);
        }
        reservation.commit();
    }
    let committed = encode_commit_barrier(&response_id)?;
    write_response(&mut writer, &committed).await?;
    // The explicit committed frame is the client-visible terminal boundary.
    // A later half-close anomaly cannot roll back the already acknowledged and
    // committed delivery, so shutdown remains best-effort.
    let _ = shutdown_writer(&mut writer).await;
    Ok(())
}

fn encode_commit_barrier(id: &str) -> Result<Vec<u8>, BrokerError> {
    let mut bytes = serde_json::to_vec(&BrokerCommitBarrier {
        protocol: PROTOCOL,
        id,
        committed: true,
    })
    .map_err(|_| BrokerError::Malformed)?;
    if bytes.len() >= MAX_FRAME_BYTES {
        return Err(BrokerError::FrameTooLarge);
    }
    bytes.push(b'\n');
    Ok(bytes)
}

async fn write_response<W>(writer: &mut W, bytes: &[u8]) -> Result<(), BrokerError>
where
    W: AsyncWrite + Unpin,
{
    timeout(RESPONSE_WRITE_TIMEOUT, async {
        writer.write_all(bytes).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| {
        BrokerError::Io(io::Error::new(
            io::ErrorKind::TimedOut,
            "broker response write timed out",
        ))
    })??;
    Ok(())
}

async fn read_delivery_ack<R>(
    reader: &mut BufReader<R>,
    expected_id: &str,
) -> Result<(), BrokerError>
where
    R: AsyncRead + Unpin,
{
    let mut bytes = Vec::new();
    let read = timeout(
        DELIVERY_ACK_TIMEOUT,
        reader
            .take((MAX_FRAME_BYTES + 1) as u64)
            .read_until(b'\n', &mut bytes),
    )
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "broker delivery ACK timed out"))??;
    if read == 0 || bytes.last() != Some(&b'\n') {
        return Err(BrokerError::Malformed);
    }
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(BrokerError::FrameTooLarge);
    }
    bytes.pop();
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    let ack: BrokerDeliveryAck =
        serde_json::from_slice(&bytes).map_err(|_| BrokerError::Malformed)?;
    if ack.protocol != PROTOCOL || ack.id != expected_id || !ack.delivered {
        return Err(BrokerError::Malformed);
    }
    Ok(())
}

async fn shutdown_writer<W>(writer: &mut W) -> Result<(), BrokerError>
where
    W: AsyncWrite + Unpin,
{
    timeout(RESPONSE_WRITE_TIMEOUT, writer.shutdown())
        .await
        .map_err(|_| {
            BrokerError::Io(io::Error::new(
                io::ErrorKind::TimedOut,
                "broker response shutdown timed out",
            ))
        })??;
    Ok(())
}

async fn wait_for_peer_disconnect<R>(reader: &mut R)
where
    R: AsyncRead + Unpin,
{
    let mut byte = [0_u8; 1];
    let _ = reader.read(&mut byte).await;
}

pub(crate) fn new_broker_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub(crate) fn has_forbidden_control_bytes(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .any(|&byte| matches!(byte, 0..=8 | 11 | 12 | 14..=31 | 127))
}

pub(crate) fn validate_plain_text_bytes(field: &str, bytes: &[u8]) -> Result<(), BrokerError> {
    if std::str::from_utf8(bytes).is_err() {
        return Err(BrokerError::invalid(field, "Text must be valid UTF-8.")
            .with_next("Encode the text as plain UTF-8 and retry."));
    }
    if has_forbidden_control_bytes(bytes) {
        return Err(
            BrokerError::invalid(field, "Text contains a disallowed control character.")
                .with_next("Remove control characters and write the text again as plain UTF-8."),
        );
    }
    Ok(())
}

/// Scan the bounded broker arguments once, before authority reservation or any
/// executor side effect. Keep paths as borrowed segments and format only on error.
fn validate_argument_text(arguments: &Value) -> Result<(), BrokerError> {
    enum Part<'a> {
        Key(&'a str),
        Index(usize),
    }
    fn forbidden(text: &str) -> bool {
        has_forbidden_control_bytes(text.as_bytes())
    }
    fn refusal(parts: &[Part<'_>], key: bool) -> BrokerError {
        let mut field = String::new();
        for part in parts {
            match part {
                Part::Index(index) => {
                    field.push('[');
                    field.push_str(&index.to_string());
                    field.push(']');
                }
                Part::Key(name) => {
                    if name.chars().enumerate().all(|(index, ch)| {
                        ch == '_' || ch.is_alphabetic() || (index > 0 && ch.is_numeric())
                    }) && !name.is_empty()
                    {
                        if !field.is_empty() {
                            field.push('.');
                        }
                        field.push_str(name);
                    } else {
                        field.push('[');
                        field
                            .push_str(&serde_json::to_string(name).expect("a JSON key serializes"));
                        field.push(']');
                    }
                }
            }
        }
        if field.is_empty() {
            field.push('$');
        }
        BrokerError::invalid(
            field,
            if key {
                "An object key contains a disallowed control character."
            } else {
                "Text contains a disallowed control character."
            },
        )
        .with_next("Remove control characters and write the text again as plain UTF-8.")
    }
    fn visit<'a>(value: &'a Value, path: &mut Vec<Part<'a>>) -> Result<(), BrokerError> {
        match value {
            Value::String(text) if forbidden(text) => return Err(refusal(path, false)),
            Value::Array(items) => {
                for (index, item) in items.iter().enumerate() {
                    path.push(Part::Index(index));
                    visit(item, path)?;
                    path.pop();
                }
            }
            Value::Object(object) => {
                for (key, item) in object {
                    // Name the enclosing object, never echo the offending key.
                    if forbidden(key) {
                        return Err(refusal(path, true));
                    }
                    path.push(Part::Key(key));
                    visit(item, path)?;
                    path.pop();
                }
            }
            _ => {}
        }
        Ok(())
    }
    visit(arguments, &mut Vec::new())
}

async fn execute_request(
    request: BrokerRequest,
    expected_token: &str,
    policy: &ToolPolicy,
    cardinality: SharedTransactionCardinality,
    executor: Arc<dyn ToolExecutor>,
    delivery_id: &str,
) -> Result<ExecutedRequest, (String, BrokerError)> {
    let id = request.id;
    if id.is_empty() || id.len() > 256 || id.contains(['\n', '\r', '\0']) {
        return Err(("invalid-request-id".into(), BrokerError::Malformed));
    }
    if request.protocol != PROTOCOL {
        return Err((id, BrokerError::Malformed));
    }
    if !constant_time_eq(request.token.as_bytes(), expected_token.as_bytes()) {
        return Err((id, BrokerError::Authentication));
    }
    let method = ToolMethod::parse(&request.method).ok_or_else(|| {
        let error = BrokerError::MethodDenied;
        (id.clone(), error)
    })?;
    if method != ToolMethod::NativeDeliveredText {
        validate_argument_text(&request.params).map_err(|error| {
            let error = if method == ToolMethod::InterfaceLabels {
                BrokerError::invalid_interface_labels()
            } else {
                error
            };
            (id.clone(), error)
        })?;
    }
    executor
        .enforce_turn_policy(method, &request.params)
        .map_err(|error| (id.clone(), error))?;
    // A Don't-save connection explains a blocked save even when saving was
    // already off. Both gates still run before reservation or execution.
    enforce_policy(policy, method).map_err(|error| (id.clone(), error))?;
    tools::enforce_run_budget(policy, method, &request.params, request.call_id.as_deref())
        .await
        .map_err(|error| (id.clone(), error))?;
    let reservation = TransactionReservation::reserve(cardinality, method, policy)
        .map_err(|error| (id.clone(), error))?;
    if request.call_id.as_ref().is_some_and(|call_id| {
        call_id.is_empty() || call_id.len() > 256 || call_id.contains(['\n', '\r', '\0'])
    }) {
        return Err((id, BrokerError::Malformed));
    }
    let result = executor
        .execute_attributed(policy, method, request.params, delivery_id, request.call_id)
        .await
        .map_err(|error| (id.clone(), error))?;
    Ok(ExecutedRequest {
        id,
        result,
        method,
        reservation,
    })
}

fn encode_response(response: &BrokerResponse) -> Result<Vec<u8>, BrokerError> {
    let mut writer = BoundedJsonBuffer::new(MAX_FRAME_BYTES - 1);
    if serde_json::to_writer(&mut writer, response).is_err() {
        return Err(if writer.overflowed {
            BrokerError::FrameTooLarge
        } else {
            BrokerError::Malformed
        });
    }
    writer.bytes.push(b'\n');
    Ok(writer.bytes)
}

fn bounded_frame_error() -> Value {
    json!({
        "code": "frame_too_large",
        "message": "The tool response exceeded the bounded broker frame.",
        "retryable": false,
        "next": "The result was too large. Request a smaller page or file instead of repeating this call."
    })
}

/// The flag reports whether the frame limit replaced the original response.
fn encode_response_or_bounded_error(
    response: BrokerResponse,
) -> Result<(Vec<u8>, bool), BrokerError> {
    match encode_response(&response) {
        Ok(bytes) => Ok((bytes, false)),
        Err(BrokerError::FrameTooLarge) => encode_response(&BrokerResponse {
            protocol: PROTOCOL,
            id: response.id,
            ok: false,
            result: None,
            error: Some(bounded_frame_error()),
        })
        .map(|bytes| (bytes, true)),
        Err(error) => Err(error),
    }
}

pub(crate) fn enforce_policy(policy: &ToolPolicy, method: ToolMethod) -> Result<(), BrokerError> {
    use crate::broker::tools::ToolPermission;
    match method.permission() {
        ToolPermission::MemoryRead if !policy.use_memory => Err(BrokerError::MemoryDisabled),
        ToolPermission::MemoryWrite if !policy.propose_memory_updates => {
            Err(BrokerError::ProposalDisabled)
        }
        _ => Ok(()),
    }
}

pub(crate) fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

pub(crate) fn error_body(error: &BrokerError) -> Value {
    if let BrokerError::WithReason { source, .. } = error {
        return error_body(source);
    }
    if let BrokerError::WithAttentionNext(source) = error {
        let mut body = error_body(source);
        body["next"] = json!("Leave the item waiting on its card and tell the user, in their language and without naming a button, that they can turn it on from the card or ask again in a clean message.");
        return body;
    }
    fn sentence(message: &str) -> String {
        let message = message.trim_end();
        if message.ends_with('.') {
            message.to_owned()
        } else {
            format!("{message}.")
        }
    }
    // OS errors can embed a private path. Their diagnostic details stay off
    // the model-facing boundary.
    let message = match error {
        BrokerError::Io(_) => "The tool service had a temporary problem.".to_owned(),
        _ => sentence(&error.to_string()),
    };
    if matches!(error, BrokerError::ConnectionDontSave) {
        return json!({"code":"proposal_disabled", "message":message, "retryable":false,
            "next":"", "reason":"connection_dont_save"});
    }
    if let BrokerError::ProviderApprovalRequired {
        provider,
        services,
        next,
    } = error
    {
        return json!({"code":"needs_approval", "message":message, "retryable":false,
            "next":next, "connection_id":provider, "services":services, "reason":"provider_service_approval"});
    }
    if let BrokerError::CustomApprovalRequired {
        connection_id,
        tool_name,
    } = error
    {
        return json!({"code":"needs_approval", "message":message, "retryable":false,
            "next":"The user can review this connection in Settings before starting a new message.",
            "connection_id":connection_id, "tool_name":tool_name, "reason":"needs_approval"});
    }
    if let BrokerError::CustomApprovalRefused {
        connection_id,
        tool_name,
        cause,
    } = error
    {
        return json!({"code":"needs_approval", "message":message, "retryable":false,
            "next":"", "connection_id":connection_id, "tool_name":tool_name, "reason":cause.reason()});
    }
    if let BrokerError::WithNext { source, next } = error {
        let mut body = error_body(source);
        if matches!(
            source.as_ref(),
            BrokerError::UntrustedTextPaused | BrokerError::ProtectedPath
        ) {
            // A web/path refusal supplies its own cause instead of a
            // generic pause or private-data message.
            body["message"] = json!(sentence(next));
            body["next"] = json!("");
        } else {
            body["next"] = json!(next);
        }
        return body;
    }
    let (next, retryable) = match error {
        BrokerError::CustomApprovalRequired { .. } | BrokerError::CustomApprovalRefused { .. } | BrokerError::ProviderApprovalRequired { .. } => unreachable!("handled above"),
        BrokerError::OutboundPaused | BrokerError::UntrustedTextPaused => ("", false),
        BrokerError::ProtectedPath => (
            "Use an allowed workspace file or another tool.",
            false,
        ),
        BrokerError::OutsideWorkspace => (
            crate::custom_connections::taint::OUTSIDE_WORKSPACE_REFUSAL,
            false,
        ),
        BrokerError::WithNext { .. } | BrokerError::WithReason { .. } | BrokerError::WithAttentionNext(_) => unreachable!("handled above"),
        BrokerError::MethodDenied | BrokerError::MemoryDisabled | BrokerError::ProposalDisabled | BrokerError::ConnectionDontSave => ("", false),
        BrokerError::Malformed => (
            "Correct the request fields before calling again.",
            false,
        ),
        BrokerError::InvalidArguments { .. }
        | BrokerError::Conflict
        | BrokerError::ResearchRequestConflict
        | BrokerError::ResearchHandoffLimit { .. }
        | BrokerError::SecContactRequired(_)
        | BrokerError::EmptyResult => ("", false),
        BrokerError::ResultTooLarge { .. } => (RESULT_TOO_LARGE_NEXT, false),
        BrokerError::ProviderFailure { kind, next, .. } => {
            (next.as_ref(), *kind == ProviderFailureKind::Preparing)
        }
        BrokerError::FrameTooLarge => (
            "The result was too large. Request a smaller page or file instead of repeating this call.",
            false,
        ),
        BrokerError::BudgetExceeded { .. } | BrokerError::ArtifactLimit { .. } => ("", false),
        BrokerError::FigureDiffers { .. } => ("", false),
        BrokerError::Authentication => ("The tool request was rejected. Do not retry it.", false),
        BrokerError::Io(_) => (
            "One changed attempt is reasonable; do not loop on the same call.",
            true,
        ),
        BrokerError::Execution(_) | BrokerError::PythonWorkerBusy => (
            "Change the request or the approach. Do not repeat the identical call.",
            false,
        ),
        BrokerError::KeychainBusy => (
            "Call this once more. If it fails again, tell the user the key change has not finished and continue without this connection.",
            true,
        ),
        BrokerError::KeychainUnavailable => (
            if cfg!(windows) {
                "Tell the user that Loupist could not read the saved key and to try again in a moment. Continue this reply without this connection."
            } else {
                "Tell the user to answer the macOS prompt with Always Allow, or unlock the keychain, and then ask again. Continue this reply without this connection."
            },
            false,
        ),
        BrokerError::KeychainPermissionRequired => (
            "Tell the user to open Settings > Data connections and choose Allow access, then ask again. Continue this reply without this connection.",
            false,
        ),
        BrokerError::Offline(_) => (
            "Do not repeat this read this turn. Other sources may still be reachable; if none is, answer from evidence already available and say that this source could not be reached.",
            false,
        ),
    };
    let mut body = json!({
        "code": error_code(error),
        "message": message,
        "retryable": retryable,
        "next": next,
    });
    if let BrokerError::FigureDiffers { figures, .. } = error {
        body["figures"] = json!(figures
            .iter()
            .map(|(stated, cited)| json!({"stated": stated, "cited": cited}))
            .collect::<Vec<_>>());
    }
    if let BrokerError::ResultTooLarge { bytes, limit_bytes } = error {
        if let Some(bytes) = bytes {
            body["bytes"] = json!(bytes);
        }
        if let Some(limit_bytes) = limit_bytes {
            body["limit_bytes"] = json!(limit_bytes);
        }
    }
    body
}

/// As-of refusals keep their own codes so the answer's note can list them
/// (finance-point-in-time.md §3.3).
fn as_of_code(message: &str) -> Option<&'static str> {
    [
        "as_of_unsupported",
        "as_of_empty",
        "as_of_later",
        "as_of_before_check",
        "since_previous_run_unavailable",
        "cursor_axis_mismatch",
        "since_after_cutoff",
        "between_needs_from",
    ]
    .into_iter()
    .find(|code| {
        message
            .strip_prefix(code)
            .is_some_and(|rest| rest.starts_with(':'))
    })
}

fn error_code(error: &BrokerError) -> &'static str {
    match error {
        BrokerError::OutboundPaused => "outbound_paused",
        BrokerError::UntrustedTextPaused => "untrusted_text_paused",
        BrokerError::ProtectedPath => "protected_path",
        BrokerError::OutsideWorkspace => "outside_workspace",
        BrokerError::CustomApprovalRequired { .. } => "needs_approval",
        BrokerError::CustomApprovalRefused { .. } => "needs_approval",
        BrokerError::ProviderApprovalRequired { .. } => "needs_approval",
        BrokerError::MethodDenied => "method_denied",
        BrokerError::MemoryDisabled => "memory_disabled",
        BrokerError::ProposalDisabled => "proposal_disabled",
        BrokerError::ConnectionDontSave => "proposal_disabled",
        BrokerError::Authentication => "authentication_failed",
        BrokerError::FrameTooLarge => "frame_too_large",
        BrokerError::InvalidArguments { expected, .. } => {
            as_of_code(expected).unwrap_or("malformed_request")
        }
        BrokerError::Malformed => "malformed_request",
        BrokerError::Conflict => "conflict",
        BrokerError::ResearchRequestConflict => "research_request_conflict",
        BrokerError::ResearchHandoffLimit { .. } => "research_handoff_limit",
        BrokerError::WithNext { source, .. }
        | BrokerError::WithReason { source, .. }
        | BrokerError::WithAttentionNext(source) => error_code(source),
        BrokerError::Execution(message) if message == "world_revision_expired" => {
            "world_revision_expired"
        }
        BrokerError::Execution(message) if message == "memory_revision_expired" => {
            "memory_revision_expired"
        }
        BrokerError::Execution(message) => as_of_code(message).unwrap_or("execution_failed"),
        BrokerError::PythonWorkerBusy => "execution_failed",
        BrokerError::EmptyResult => "empty_result",
        BrokerError::ResultTooLarge { .. } => "result_too_large",
        BrokerError::ProviderFailure { kind, .. } => kind.code(),
        BrokerError::SecContactRequired(_) => "sec_contact_required",
        BrokerError::KeychainBusy => "keychain_busy",
        BrokerError::KeychainUnavailable => "keychain_unavailable",
        BrokerError::KeychainPermissionRequired => "keychain_permission_required",
        BrokerError::Offline(_) => "offline",
        BrokerError::BudgetExceeded { .. } | BrokerError::ArtifactLimit { .. } => {
            "transaction_limit"
        }
        BrokerError::FigureDiffers { .. } => "figure_differs",
        BrokerError::Io(_) => "io_failed",
    }
}

/// Bounded, turn-local diagnostics shared by broker calls and observed Pi tools.
/// This is independent of staged delivery state and never participates in ACKs.
pub struct ToolTraceCapture {
    started: std::time::Instant,
    state: StdMutex<ToolTraceState>,
}

#[derive(Default)]
struct ToolTraceState {
    python_runs: std::collections::BTreeMap<String, crate::domain::PythonRunTrace>,
    trace: crate::domain::ChatToolTrace,
    connector_keychain_statuses:
        std::collections::BTreeSet<crate::finance_credentials::KeychainReadStatus>,
    observed:
        std::collections::BTreeMap<String, (crate::domain::ChatToolTraceEntry, std::time::Instant)>,
}

impl Default for ToolTraceCapture {
    fn default() -> Self {
        Self {
            started: std::time::Instant::now(),
            state: StdMutex::default(),
        }
    }
}

fn trace_millis(duration: std::time::Duration) -> u64 {
    duration.as_millis().min(u64::MAX as u128) as u64
}

// Count serialized bytes without allocating or retaining a provider payload.
fn trace_result_size(value: &Value) -> Option<u64> {
    struct Counter(u64);
    impl io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len() as u64);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut counter = Counter(0);
    serde_json::to_writer(&mut counter, value).ok()?;
    Some(counter.0)
}

fn trace_text(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let mut end = limit.saturating_sub(14).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...[truncated]", &text[..end])
}

fn secret_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    [
        "secret",
        "token",
        "key",
        "password",
        "passwd",
        "authorization",
        "credential",
        "cookie",
    ]
    .iter()
    .any(|part| key.contains(part))
}

fn redacted_trace_key(key: &str) -> bool {
    secret_key(key) || key.eq_ignore_ascii_case("content_base64")
}

fn decoded_base64_byte_len(encoded: &str) -> u64 {
    let len = encoded.len();
    if len == 0 {
        return 0;
    }
    let padding = encoded.bytes().rev().take(2).filter(|&b| b == b'=').count();
    ((len / 4).saturating_mul(3).saturating_sub(padding)) as u64
}

fn trace_params_for_method<'a>(method: &str, params: &'a Value) -> std::borrow::Cow<'a, Value> {
    if method != "native.authorize" {
        return std::borrow::Cow::Borrowed(params);
    }
    let mut sanitized = serde_json::Map::new();
    if let Some(name) = params.get("name").and_then(Value::as_str) {
        sanitized.insert("name".into(), json!(trace_text(name, 64)));
    }
    if let Some(io) = params.get("io").and_then(Value::as_object) {
        let mut io_summary = serde_json::Map::new();
        if let Some(op) = io.get("op").and_then(Value::as_str) {
            io_summary.insert("op".into(), json!(trace_text(op, 64)));
        }
        if let Some(offset) = io.get("offset").and_then(Value::as_u64) {
            io_summary.insert("offset".into(), json!(offset));
        }
        if let Some(max_bytes) = io.get("max_bytes").and_then(Value::as_u64) {
            io_summary.insert("max_bytes".into(), json!(max_bytes));
        }
        if let Some(create_parents) = io.get("create_parents").and_then(Value::as_bool) {
            io_summary.insert("create_parents".into(), json!(create_parents));
        }
        if let Some(encoded) = io.get("content_base64").and_then(Value::as_str) {
            io_summary.insert(
                "content_bytes".into(),
                json!(decoded_base64_byte_len(encoded)),
            );
        }
        sanitized.insert("io".into(), Value::Object(io_summary));
    }
    std::borrow::Cow::Owned(Value::Object(sanitized))
}

fn trace_redact(value: &Value, depth: usize) -> Value {
    if depth > 16 {
        return json!({"_truncated": true});
    }
    match value {
        Value::Object(object) if object.len() > 256 => json!({"_truncated": true}),
        Value::Array(array) if array.len() > 256 => json!({"_truncated": true}),
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| {
                    (
                        trace_text(key, 256),
                        if redacted_trace_key(key) {
                            json!("[REDACTED]")
                        } else {
                            trace_redact(value, depth + 1)
                        },
                    )
                })
                .collect(),
        ),
        Value::Array(array) => Value::Array(
            array
                .iter()
                .map(|value| trace_redact(value, depth + 1))
                .collect(),
        ),
        Value::String(text) => {
            // No result body is ever passed to this function.
            if crate::util::credential_text::contains_credential_text(text) {
                json!("[REDACTED]")
            } else {
                json!(trace_text(text, 2048))
            }
        }
        value => value.clone(),
    }
}

fn trace_error_text(value: Option<&Value>) -> Value {
    // Provider error text can echo a credential in prose, so any credential
    // word suppresses the whole message.
    let conservative = value.and_then(Value::as_str).is_some_and(|text| {
        let lower = text.to_ascii_lowercase();
        [
            "bearer ",
            "basic ",
            "sk-",
            "-----begin",
            "password",
            "passwd",
            "api_key",
            "apikey",
            "api-key",
            "access_token",
            "authorization",
            "secret",
            "token=",
            "key=",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
            || crate::util::credential_text::contains_credential_text(text)
    });
    if conservative {
        json!("[REDACTED]")
    } else {
        trace_redact(value.unwrap_or(&Value::Null), 0)
    }
}

fn trace_value(value: &Value) -> Value {
    let redacted = trace_redact(value, 0);
    if serde_json::to_vec(&redacted).map_or(true, |bytes| {
        bytes.len() > crate::domain::MAX_TOOL_TRACE_VALUE_BYTES
    }) {
        json!({"_truncated": true})
    } else {
        redacted
    }
}

fn trace_error(value: &Value, reason: &str) -> Value {
    // Retain the error contract even when the message exceeds the byte budget.
    let mut error = json!({
        "code": value.get("code").and_then(Value::as_str).map(|code| trace_text(code, 128)),
        "message": trace_error_text(value.get("message")),
        "retryable": value.get("retryable").and_then(Value::as_bool),
        "next": trace_error_text(value.get("next")),
        "reason": reason,
    });
    if value.get("code").and_then(Value::as_str) == Some("needs_approval") {
        for field in ["connection_id", "tool_name"] {
            error[field] = value
                .get(field)
                .and_then(Value::as_str)
                .map(|v| trace_text(v, 128))
                .into();
        }
    }
    for limit in [512, 256, 128, 64] {
        if serde_json::to_vec(&error)
            .is_ok_and(|bytes| bytes.len() <= crate::domain::MAX_TOOL_TRACE_VALUE_BYTES)
        {
            break;
        }
        for key in ["message", "next"] {
            if let Some(text) = error[key].as_str() {
                error[key] = json!(trace_text(text, limit));
            }
        }
    }
    error
}

impl ToolTraceCapture {
    pub(crate) fn record_connector_keychain_status(
        &self,
        status: crate::finance_credentials::KeychainReadStatus,
    ) {
        if let Ok(mut state) = self.state.lock() {
            state.connector_keychain_statuses.insert(status);
        }
    }

    pub(crate) fn connector_keychain_statuses(
        &self,
    ) -> std::collections::BTreeSet<crate::finance_credentials::KeychainReadStatus> {
        self.state
            .lock()
            .map(|state| state.connector_keychain_statuses.clone())
            .unwrap_or_default()
    }

    fn entry(
        &self,
        call_id: Option<&str>,
        name: &str,
        component: Option<&str>,
        args: Option<&Value>,
    ) -> crate::domain::ChatToolTraceEntry {
        crate::domain::ChatToolTraceEntry {
            call_id: call_id.map(|id| trace_text(id, 256)),
            name: trace_text(name, 256),
            component: component.map(|id| trace_text(id, 256)),
            args: args.map(trace_value),
            start_offset_ms: trace_millis(self.started.elapsed()),
            duration_ms: 0,
            outcome: crate::domain::ToolTraceOutcome::Error,
            error: None,
            result_bytes: None,
            origin: None,
            parent_step: None,
            python: None,
        }
    }

    fn begin(
        self: Arc<Self>,
        call_id: Option<&str>,
        name: &str,
        component: Option<&str>,
        args: Option<&Value>,
    ) -> ToolTraceGuard {
        let entry = self.entry(call_id, name, component, args);
        ToolTraceGuard {
            capture: self,
            entry: Some(entry),
            started: std::time::Instant::now(),
        }
    }

    pub(crate) fn observe_start(&self, call_id: &str, name: &str, args: &Value) {
        if !matches!(
            name,
            "capability_load" | "read" | "write" | "edit" | "ls" | "find" | "grep"
        ) {
            return;
        }
        let capability = name == "capability_load";
        let entry = self.entry(
            Some(call_id),
            name,
            if capability {
                args.get("id").and_then(Value::as_str)
            } else {
                None
            },
            if capability { Some(args) } else { None },
        );
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.observed.len() + state.trace.entries.len() >= crate::domain::MAX_TOOL_TRACE_ENTRIES
        {
            state.trace.truncated = true;
            return;
        }
        state
            .observed
            .insert(trace_text(call_id, 256), (entry, std::time::Instant::now()));
    }

    pub(crate) fn observe_end(&self, call_id: &str, failed: bool, result: &Value) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if let Some((mut entry, started)) = state.observed.remove(&trace_text(call_id, 256)) {
            entry.duration_ms = trace_millis(started.elapsed());
            entry.outcome = if failed {
                crate::domain::ToolTraceOutcome::Error
            } else {
                crate::domain::ToolTraceOutcome::Ok
            };
            if entry.name == "capability_load" {
                entry.result_bytes = trace_result_size(result);
                if failed {
                    const CODE: &str = "capability_load_failed";
                    entry.error = Some(trace_error(
                        &json!({
                            "code": CODE,
                            "message": result.get("content").and_then(Value::as_array)
                                .and_then(|content| content.iter().find_map(|item| item.get("text").and_then(Value::as_str))),
                            "retryable": false,
                            "next": null,
                        }),
                        CODE,
                    ));
                }
            }
            state.trace.push(entry);
        }
    }

    pub(crate) fn record_python_read(
        &self,
        parent: Option<&str>,
        read: &crate::python_run::ledger::ReadSummary,
    ) {
        let Some(parent) = parent else {
            return;
        };
        // Unknown names are user data and must not leak into the run log.
        let name = ToolMethod::from_tool_name(&read.tool)
            .filter(|method| method.safety().python != tool_class::PythonExposure::NoPython)
            .map(|method| method.tool_name())
            .unwrap_or_else(|| match read.tool.as_str() {
                "dataset" | "followed" | "price" => read.tool.clone(),
                _ => "python.read".into(),
            });
        let mut entry = self.entry(None, &name, None, None);
        entry.origin = Some(crate::domain::ToolTraceOrigin::Python);
        entry.parent_step = Some(trace_text(parent, 256));
        if read.status == "ok" {
            entry.outcome = crate::domain::ToolTraceOutcome::Ok;
        } else {
            entry.error = Some(json!({"code":read.status}));
        }
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .trace
            .push(entry);
    }

    pub(crate) fn record_python_run(
        &self,
        step: &str,
        reads: u32,
        rounds: u32,
        replay: Option<crate::datasets::DatasetRef>,
    ) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.python_runs.insert(
            trace_text(step, 256),
            crate::domain::PythonRunTrace {
                reads,
                rounds,
                replay,
            },
        );
    }

    pub(crate) fn mark_untrusted_text(&self) {
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .trace
            .untrusted_text = true;
    }

    pub fn snapshot(&self) -> crate::domain::ChatToolTrace {
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let mut trace = state.trace.clone();
        for (entry, started) in state.observed.values() {
            let mut entry = entry.clone();
            entry.duration_ms = trace_millis(started.elapsed());
            entry.error = Some(
                json!({"code": "interrupted", "reason": "interrupted", "message": "Tool did not finish before the turn ended", "retryable": false, "next": null}),
            );
            trace.push(entry);
        }
        trace.entries.sort_by_key(|entry| entry.start_offset_ms);
        trace
    }

    /// Whether the host refused a call of this model tool call with `code`
    /// (a native tool's authorization or the broker method itself). The broker
    /// records the refusal before it answers, so it is here by the time Pi
    /// reports the tool as finished.
    pub(crate) fn refused(&self, call_id: &str, code: &str) -> bool {
        let call_id = trace_text(call_id, 256);
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.trace.entries.iter().any(|entry| {
            entry.call_id.as_deref() == Some(call_id.as_str())
                && entry
                    .error
                    .as_ref()
                    .and_then(|error| error.get("code"))
                    .and_then(Value::as_str)
                    == Some(code)
        })
    }
}

struct ToolTraceGuard {
    capture: Arc<ToolTraceCapture>,
    entry: Option<crate::domain::ChatToolTraceEntry>,
    started: std::time::Instant,
}

impl ToolTraceGuard {
    fn finish(mut self, error: Option<Value>, result_bytes: Option<u64>) {
        if let Some(mut entry) = self.entry.take() {
            entry.duration_ms = trace_millis(self.started.elapsed());
            entry.outcome = if error.is_some() {
                crate::domain::ToolTraceOutcome::Error
            } else {
                crate::domain::ToolTraceOutcome::Ok
            };
            entry.error = error;
            entry.result_bytes = result_bytes;
            let mut state = self
                .capture
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if entry.name == "run_python" {
                entry.python = entry
                    .call_id
                    .as_ref()
                    .and_then(|id| state.python_runs.remove(id));
            }
            state.trace.push(entry);
        }
    }
}

impl Drop for ToolTraceGuard {
    fn drop(&mut self) {
        if let Some(mut entry) = self.entry.take() {
            entry.duration_ms = trace_millis(self.started.elapsed());
            entry.error = Some(
                json!({"code": "interrupted", "reason": "interrupted", "message": "Tool execution was interrupted", "retryable": false, "next": null}),
            );
            self.capture
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .trace
                .push(entry);
        }
    }
}

#[cfg(test)]
mod tests;

/// Direct in-process broker surface for the turn-scoped Loupist MCP server.
/// Preserves the exact admission, cardinality, budget, trace, and staged-delivery
/// guarantees of the IPC broker without newline socket framing.
pub(crate) struct InProcessBroker {
    policy: ToolPolicy,
    executor: Arc<dyn ToolExecutor>,
    cardinality: SharedTransactionCardinality,
}

impl InProcessBroker {
    pub(crate) fn new(policy: ToolPolicy, executor: Arc<dyn ToolExecutor>) -> Self {
        Self {
            policy,
            executor,
            cardinality: Arc::new(StdMutex::new(TransactionCardinality::default())),
        }
    }

    pub(crate) fn policy(&self) -> &ToolPolicy {
        &self.policy
    }

    pub(crate) fn delivery(&self) -> BrokerDelivery<'_> {
        BrokerDelivery {
            broker: self,
            pending: Default::default(),
        }
    }
}

/// All broker operations contributing to one HTTP response share its receipt.
pub(crate) struct BrokerDelivery<'a> {
    broker: &'a InProcessBroker,
    pending: std::collections::VecDeque<(String, TransactionReservation)>,
}

impl BrokerDelivery<'_> {
    pub(crate) async fn discard(&mut self) {
        while let Some((id, _)) = self.pending.back() {
            self.broker
                .executor
                .discard_delivery(&self.broker.policy, id)
                .await;
            self.pending.pop_back();
        }
    }

    pub(crate) async fn commit(mut self) -> Result<(), BrokerError> {
        while let Some((id, reservation)) = self.pending.pop_front() {
            if let Err(error) = self
                .broker
                .executor
                .commit_delivery(&self.broker.policy, &id)
                .await
            {
                self.broker
                    .executor
                    .discard_delivery(&self.broker.policy, &id)
                    .await;
                self.discard().await;
                return Err(error);
            }
            reservation.commit();
        }
        Ok(())
    }

    pub(crate) async fn call(
        &mut self,
        method: ToolMethod,
        params: Value,
        call_id: Option<&str>,
    ) -> Result<Value, Value> {
        let call_id_owned = match call_id {
            Some(id) if id.is_empty() || id.len() > 256 || id.contains(['\n', '\r', '\0']) => {
                return Err(error_body(&BrokerError::Malformed));
            }
            Some(id) => Some(id.to_owned()),
            None => None,
        };
        let method_name = method.as_str();
        let trace = if method != ToolMethod::NativeDeliveredText {
            self.broker.executor.tool_trace().map(|capture| {
                let spec = tools::TOOL_CATALOG.tools.iter().find(|tool| {
                    tool.name == method_name || tool.method.as_deref() == Some(method_name)
                });
                let name = if method == ToolMethod::McpCall {
                    params
                        .get("tool_name")
                        .and_then(Value::as_str)
                        .unwrap_or(method_name)
                } else {
                    spec.map_or(method_name, |tool| tool.name.as_str())
                };
                let component = spec.and_then(|tool| tool.component.as_deref()).or_else(|| {
                    matches!(method, ToolMethod::McpCall | ToolMethod::McpConnect)
                        .then(|| params.get("server_id").and_then(Value::as_str))
                        .flatten()
                });
                let sanitized = trace_params_for_method(method_name, &params);
                capture.begin(
                    call_id_owned.as_deref(),
                    name,
                    component,
                    Some(sanitized.as_ref()),
                )
            })
        } else {
            None
        };

        let previous = self.pending.len();
        let result: Result<(Value, Option<u64>), BrokerError> = async {
            if method != ToolMethod::NativeDeliveredText {
                validate_argument_text(&params).map_err(|error| {
                    if method == ToolMethod::InterfaceLabels {
                        BrokerError::invalid_interface_labels()
                    } else {
                        error
                    }
                })?;
            }
            self.broker.executor.enforce_turn_policy(method, &params)?;
            enforce_policy(&self.broker.policy, method)?;
            tools::enforce_run_budget(
                &self.broker.policy,
                method,
                &params,
                call_id_owned.as_deref(),
            )
            .await?;
            let reservation = TransactionReservation::reserve(
                self.broker.cardinality.clone(),
                method,
                &self.broker.policy,
            )?;
            let id = new_broker_token();
            self.pending.push_back((id.clone(), reservation));
            let value = self
                .broker
                .executor
                .execute_attributed(&self.broker.policy, method, params, &id, call_id_owned)
                .await?;
            let result_bytes = trace_result_size(&value);
            if result_bytes.is_none_or(|n| n as usize > MAX_FRAME_BYTES) {
                return Err(BrokerError::FrameTooLarge);
            }
            Ok((value, result_bytes))
        }
        .await;

        match result {
            Ok((value, result_bytes)) => {
                if let Some(trace) = trace {
                    trace.finish(None, result_bytes);
                }
                Ok(value)
            }
            Err(error) => {
                // A compound tool (e.g. grep) can skip a failed file read and continue.
                if let Some((id, _)) = self.pending.get(previous) {
                    self.broker
                        .executor
                        .discard_delivery(&self.broker.policy, id)
                        .await;
                    self.pending.pop_back();
                }
                let body = error_body(&error);
                if let Some(trace) = trace {
                    let traced = trace_error(&body, error.trace_reason());
                    trace.finish(Some(traced), None);
                }
                Err(body)
            }
        }
    }
}
