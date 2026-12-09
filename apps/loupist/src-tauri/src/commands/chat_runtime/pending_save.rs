//! Private host-admitted work captured once, after the broker settlement barrier.
mod manifest;
use super::*;
use crate::{
    chat::{
        bot_memory::{BotMemory, StagedBotMemory},
        handoff::StagedHandoff,
    },
    commands::{
        assets::wire::AssetRow,
        tool_executor::{
            StagedFiling, StagedKnowledgeRead, StagedPrinciple, StagedResearch, StagedSetup,
            StagedSource, StagedVocabulary,
        },
        types::ChatKnowledgePin,
    },
    custom_connections::taint::{CustomOrigin, TurnTaint},
    domain::LensReceipt,
    knowledge::assets::{saved_read::StagedPriceRead, ThesisUpdate},
};

/// The turn's taint as its commit needs it: whether third-party text reached
/// the model, the custom connection that marked it, and Don't save.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct StoredTaint {
    untrusted_text: bool,
    dont_save: bool,
    origin: Option<CustomOrigin>,
}

impl StoredTaint {
    pub(super) fn of(taint: &TurnTaint) -> Self {
        Self {
            untrusted_text: taint.has_untrusted_content(),
            dont_save: taint.memory_blocked(),
            origin: taint.origin(),
        }
    }

    /// A taint that marks a retried commit as the original turn was marked.
    pub(super) fn restore(&self) -> TurnTaint {
        let taint = TurnTaint::default();
        if self.untrusted_text {
            taint.mark_untrusted_text();
        }
        if let Some(origin) = &self.origin {
            taint.mark(&origin.connection_id, &origin.name, self.dont_save);
        }
        taint
    }
}

/// Everything the reply's Memory transaction commits, as the turn staged it
/// under its own rules: a cutoff, third-party text and Don't save already
/// shaped what is here, so committing it again can never keep more.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct StagedCommitV1 {
    pub update_memory: bool,
    pub pins: Vec<ChatKnowledgePin>,
    pub sources: Vec<StagedSource>,
    pub context_reads: Vec<StagedKnowledgeRead>,
    pub citation_reads: Vec<StagedKnowledgeRead>,
    pub lens_deliveries: Vec<LensReceipt>,
    pub research: Option<StagedResearch>,
    #[serde(default)]
    pub note_delivery: Option<String>,
    pub principles: Vec<StagedPrinciple>,
    pub filings: Vec<StagedFiling>,
    pub theses: Vec<(String, ThesisUpdate)>,
    pub vocabulary: Vec<StagedVocabulary>,
    pub price_reads: Vec<(AssetRow, StagedPriceRead)>,
    pub setup: Option<StagedSetup>,
    #[serde(default, alias = "handoff", deserialize_with = "decode_handoffs")]
    pub handoffs: Vec<StagedHandoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer_selection:
        Option<crate::commands::workspace_ui::composer_model::ComposerModelSelection>,
    /// Bot memory changes with the review ids offered, for a Bot reply.
    pub bot_memory: Option<(Vec<StagedBotMemory>, Vec<String>)>,
    pub bot_memory_basis: Option<BotMemory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_context_digest: Option<String>,
    pub user_message_id: Option<String>,
    pub taint: StoredTaint,
    pub unattended: bool,
    /// When the turn started: a Memory reset since then refuses the commit.
    pub started_at_ms: i64,
    pub created_at_ms: i64,
    pub surface: Option<crate::chat::surface::ChatSurface>,
    /// The turn's cutoff, kept for the record; its inputs already obey it.
    pub as_of: Option<String>,
    /// The title the reply's save applies, when its checkpoint did not.
    pub title: Option<String>,
}

/// Earlier manifests stored one optional handoff under the singular field.
fn decode_handoffs<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Vec<StagedHandoff>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Saved {
        Many(Vec<StagedHandoff>),
        One(Option<Box<StagedHandoff>>),
    }
    Ok(match Saved::deserialize(input)? {
        Saved::Many(rows) => rows,
        Saved::One(row) => row.into_iter().map(|row| *row).collect(),
    })
}

impl StagedCommitV1 {
    pub(super) fn bot_memory_review(&self) -> (Vec<String>, crate::chat::bot_memory::Leaving) {
        self.bot_memory
            .as_ref()
            .map(|(staged, reviewed)| {
                (
                    reviewed.clone(),
                    crate::chat::bot_memory::Leaving::of(staged),
                )
            })
            .unwrap_or_default()
    }
}

const MAGIC_V1: &[u8; 8] = b"LOUPSV01";
const MAGIC: &[u8; 8] = b"LOUPSV02";
const MAX_SOURCE: usize = 8 << 20;
const MAX_FILE: usize = 64 << 20;
const MAX_MANIFEST: usize = 8 << 20;
const MAX_ITEMS: usize = 4096;

fn invalid() -> CommandError {
    CommandError::invalid("Pending Memory data is unavailable")
}

#[derive(Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Purpose {
    Source,
    ToolRead,
    ContextRead,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ByteRange {
    purpose: Purpose,
    ordinal: usize,
    offset: usize,
    length: usize,
    digest: String,
}

#[derive(Serialize)]
struct Manifest<'a> {
    plan: &'a StagedCommitV1,
    ranges: Vec<ByteRange>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredManifest {
    plan: StagedCommitV1,
    ranges: Vec<ByteRange>,
}

pub(super) struct Payload<'a> {
    manifest: Manifest<'a>,
    bodies: Vec<&'a [u8]>,
    len: usize,
    metadata_len: usize,
}

impl StagedCommitV1 {
    fn ranges(&self) -> impl Iterator<Item = (Purpose, usize, &[u8])> {
        use crate::commands::tool_executor::AckedPayload;
        self.sources
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                crate::knowledge::Coverage::parse(&s.coverage)
                    .ok()
                    .filter(|coverage| coverage.retains_bytes())
                    .map(|_| (Purpose::Source, i, s.bytes.as_ref()))
            })
            .chain(
                [
                    (Purpose::ToolRead, &self.citation_reads),
                    (Purpose::ContextRead, &self.context_reads),
                ]
                .into_iter()
                .flat_map(|(purpose, reads)| {
                    reads.iter().enumerate().filter_map(move |(i, read)| {
                        if let AckedPayload::Source {
                            bytes, coverage, ..
                        } = &read.payload
                        {
                            crate::knowledge::Coverage::parse(coverage)
                                .ok()
                                .filter(|coverage| coverage.retains_bytes())
                                .map(|_| (purpose, i, bytes.as_ref()))
                        } else {
                            None
                        }
                    })
                }),
            )
    }

    /// Hold the originating connection's settings generation while this save is admitted.
    pub(super) fn connection_authority(
        &self,
        state: &AppState,
        owner: &str,
    ) -> Result<
        Option<Vec<tokio::sync::OwnedMutexGuard<crate::custom_connections::service::Service>>>,
        CommandError,
    > {
        let origins = self
            .taint
            .origin
            .iter()
            .chain(self.sources.iter().filter_map(|s| s.custom_origin.as_ref()))
            .map(|origin| origin.connection_id.as_str())
            .collect::<std::collections::BTreeSet<_>>();
        connection_guards(state, owner, origins)
    }

    fn validate(&self) -> Result<(), CommandError> {
        let count = self.pins.len()
            + self.sources.len()
            + self.context_reads.len()
            + self.citation_reads.len()
            + self.lens_deliveries.len()
            + self.principles.len()
            + self.filings.len()
            + self.theses.len()
            + self.vocabulary.len()
            + self.price_reads.len()
            + self
                .filings
                .iter()
                .map(|filing| filing.deltas.len())
                .sum::<usize>()
            + self
                .bot_memory
                .as_ref()
                .map_or(0, |(edits, reviewed)| edits.len() + reviewed.len())
            + self
                .setup
                .as_ref()
                .map_or(0, |setup| setup.follow.len() + setup.unfollow.len());
        if count > MAX_ITEMS
            || self.handoffs.len() > crate::commands::tool_executor::MAX_RESEARCH_HANDOFFS_PER_REPLY
            || self.taint.dont_save
            || !self.update_memory
            || self.as_of.is_some() && (!self.price_reads.is_empty() || !self.theses.is_empty())
            || self.taint.untrusted_text
                && (!self.principles.is_empty()
                    || self.bot_memory.as_ref().is_some_and(|(edits, reviewed)| {
                        edits.iter().any(|e| !e.removes_entry()) || !reviewed.is_empty()
                    }))
        {
            return Err(invalid());
        }
        let mut refs = std::collections::BTreeSet::new();
        for source in &self.sources {
            if source.request_ref.is_empty() || !refs.insert(source.request_ref.as_str()) {
                return Err(invalid());
            }
        }
        Ok(())
    }

    pub(super) fn payload(&self) -> Result<Payload<'_>, CommandError> {
        self.validate()?;
        let mut offsets = BTreeMap::new();
        let mut bodies = Vec::new();
        let mut ranges = Vec::new();
        let mut length: usize = 0;
        for (purpose, ordinal, bytes) in self.ranges() {
            if bytes.len() > MAX_SOURCE {
                return Err(invalid());
            }
            let digest = crate::util::sha256(bytes);
            let offset = *offsets.entry(digest.clone()).or_insert_with(|| {
                let start = length;
                length += bytes.len();
                bodies.push(bytes);
                start
            });
            if length > MAX_FILE {
                return Err(invalid());
            }
            ranges.push(ByteRange {
                purpose,
                ordinal,
                offset,
                length: bytes.len(),
                digest,
            });
        }
        let manifest = Manifest { plan: self, ranges };
        let mut size = Count(0);
        serde_json::to_writer(&mut size, &manifest).map_err(|_| invalid())?;
        let len = MAGIC.len() + 4 + length + size.0;
        if len > MAX_FILE {
            return Err(invalid());
        }
        Ok(Payload {
            manifest,
            bodies,
            len,
            metadata_len: size.0,
        })
    }

    fn decode(bytes: &[u8], version: u32) -> Result<Self, CommandError> {
        let magic = match version {
            1 => MAGIC_V1,
            2 => MAGIC,
            _ => return Err(invalid()),
        };
        if bytes.len() > MAX_FILE || bytes.get(..8) != Some(magic) {
            return Err(invalid());
        }
        let size = u32::from_le_bytes(
            bytes
                .get(8..12)
                .ok_or_else(invalid)?
                .try_into()
                .map_err(|_| invalid())?,
        ) as usize;
        if size > MAX_MANIFEST {
            return Err(invalid());
        }
        let StoredManifest { mut plan, ranges } =
            manifest::decode(bytes.get(12..12 + size).ok_or_else(invalid)?)?;
        plan.validate()?;
        let bodies = &bytes[12 + size..];
        let expected: Vec<_> = plan.ranges().map(|(p, i, _)| (p, i)).collect();
        if expected.len() != ranges.len() {
            return Err(invalid());
        }
        let mut frontier = 0;
        let mut unique = BTreeMap::new();
        for ((purpose, ordinal), range) in expected.into_iter().zip(ranges) {
            if (range.purpose, range.ordinal) != (purpose, ordinal) || range.length > MAX_SOURCE {
                return Err(invalid());
            }
            let end = range.offset.checked_add(range.length).ok_or_else(invalid)?;
            let data = bodies.get(range.offset..end).ok_or_else(invalid)?;
            let representation = if let Some((start, stop, shared)) = unique.get(&range.digest) {
                if (*start, *stop) != (range.offset, end) {
                    return Err(invalid());
                }
                std::sync::Arc::clone(shared)
            } else {
                if range.offset != frontier || crate::util::sha256(data) != range.digest {
                    return Err(invalid());
                }
                frontier = end;
                let shared: std::sync::Arc<[u8]> = data.into();
                unique.insert(range.digest, (range.offset, end, shared.clone()));
                shared
            };
            match purpose {
                Purpose::Source => plan.sources[ordinal].bytes = representation,
                Purpose::ToolRead | Purpose::ContextRead => {
                    let read = if purpose == Purpose::ToolRead {
                        &mut plan.citation_reads[ordinal]
                    } else {
                        &mut plan.context_reads[ordinal]
                    };
                    if let crate::commands::tool_executor::AckedPayload::Source { bytes, .. } =
                        &mut read.payload
                    {
                        *bytes = representation;
                    }
                }
            }
        }
        if frontier != bodies.len() {
            return Err(invalid());
        }
        Ok(plan)
    }
}

struct Count(usize);

impl std::io::Write for Count {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        if self.0 > MAX_MANIFEST {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Payload<'_> {
    pub(super) fn encode(&self) -> Result<Vec<u8>, CommandError> {
        let mut bytes = Vec::with_capacity(self.len);
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&(self.metadata_len as u32).to_le_bytes());
        serde_json::to_writer(&mut bytes, &self.manifest).map_err(|_| invalid())?;
        // A host-created ticket must obey the same nesting and count limits on replay.
        manifest::check(&bytes[MAGIC.len() + 4..])?;
        for body in &self.bodies {
            bytes.extend_from_slice(body);
        }
        Ok(bytes)
    }
}

use crate::store::pending_save as tickets;

pub(super) fn prepare_live(
    state: &AppState,
    chat_id: &str,
    owner: &str,
    run_id: &str,
    answer: &ChatMessage,
    plan: &StagedCommitV1,
    witness: &crate::knowledge::memory_reset::ResetWitness,
) -> Result<tickets::Prepared, CommandError> {
    let mut chat = state
        .store
        .get_chat_in_loupist(owner, chat_id)
        .map_err(map_store)?
        .ok_or_else(|| CommandError::not_found("Chat"))?;
    let user = chat
        .messages
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User && !m.steer)
        .ok_or_else(invalid)?
        .id
        .clone();
    if plan.user_message_id.as_ref().is_some_and(|id| id != &user) {
        return Err(invalid());
    }
    let _permission = plan
        .connection_authority(state, owner)?
        .ok_or_else(|| CommandError::new("unauthorized", "Connection saving is disabled"))?;
    chat.messages.push(answer.clone());
    let payload = plan.payload()?;
    let (reviewed, leaving) = plan.bot_memory_review();
    let leaving_ids = plan
        .bot_memory_basis
        .as_ref()
        .map(|basis| leaving.entries_in(basis).into_iter().collect())
        .unwrap_or_default();
    tickets::stage(
        &state.store,
        &chat,
        &answer.id,
        &user,
        run_id,
        witness.clone(),
        2,
        payload.len,
        || {
            payload.encode().map_err(|_| {
                crate::store::StoreError::Invalid("invalid staged save payload".into())
            })
        },
        reviewed,
        leaving_ids,
        answer.created_at_ms,
    )
    .map_err(map_store)
}

pub(crate) struct PreparedReplay {
    pub(super) plan: StagedCommitV1,
    pub(super) message: ChatMessage,
    pub(super) blobs: crate::knowledge::BlobStore,
    pub(super) admitted: bool,
}

pub(crate) fn prepare_replay(
    state: &AppState,
    ticket: &tickets::PendingHeaderV1,
) -> Result<PreparedReplay, CommandError> {
    use crate::domain::ChatMessageStatus;
    state.ensure_loupist_available(&ticket.loupist_id)?;
    let bytes = tickets::read(&state.store, ticket).map_err(map_store)?;
    let plan = StagedCommitV1::decode(&bytes, ticket.payload_version)?;
    if plan.created_at_ms != ticket.created_at_ms
        || plan
            .user_message_id
            .as_ref()
            .is_some_and(|id| id != &ticket.user_id)
    {
        return Err(invalid());
    }
    let message = state
        .store
        .get_chat_in_loupist(&ticket.loupist_id, &ticket.thread_id)
        .map_err(map_store)?
        .and_then(|chat| {
            chat.messages.into_iter().find(|m| {
                m.id == ticket.message_id
                    && m.role == ChatRole::Assistant
                    && m.status == ChatMessageStatus::Complete
            })
        })
        .ok_or_else(invalid)?;
    if message.as_of != plan.as_of || message.performance.is_none() {
        return Err(invalid());
    }
    let admitted = {
        let catalog = state.store.lock().map_err(map_store)?;
        tickets::admission_in(&catalog, "main", ticket).map_err(map_store)?
            != tickets::TicketAdmission::Unverified
    } && plan
        .connection_authority(state, &ticket.loupist_id)?
        .is_some();
    let blobs = prepare_sources(
        state,
        &ticket.loupist_id,
        admitted.then_some(ticket),
        None,
        &plan,
    )?;
    Ok(PreparedReplay {
        plan,
        message,
        blobs,
        admitted,
    })
}

pub(super) fn prepare_sources(
    state: &AppState,
    owner: &str,
    ticket: Option<&tickets::PendingHeaderV1>,
    live: Option<(&str, &crate::knowledge::memory_reset::ResetWitness)>,
    plan: &StagedCommitV1,
) -> Result<crate::knowledge::BlobStore, CommandError> {
    #[cfg(test)]
    crate::pending_crash_probe::phase(&state.store, "prepare");
    let mut blobs = crate::commands::knowledge::knowledge_blobs_for_loupist(state, owner)?;
    let mut promoted = std::collections::BTreeSet::new();
    let mut live_claim = None;
    for (purpose, _, bytes) in plan.ranges() {
        if purpose != Purpose::Source
            || bytes.len() > MAX_SOURCE
            || !promoted.insert(crate::util::sha256(bytes))
        {
            continue;
        }
        if let Some(ticket) = ticket {
            tickets::promote_into(&state.store, ticket, &mut blobs, bytes).map_err(map_store)?;
        } else if let Some((thread, witness)) = live {
            if state.store.database_path().is_none() && !state.store.is_folder_catalog() {
                continue;
            }
            if live_claim.is_none() {
                live_claim = Some(
                    tickets::begin_live_promotion(&state.store, owner, thread, witness)
                        .map_err(map_store)?,
                );
            }
            if let Some(claim) = &live_claim {
                tickets::promote_live_into(&state.store, claim, &mut blobs, bytes)
                    .map_err(map_store)?;
            }
        }
    }
    #[cfg(test)]
    crate::pending_crash_probe::phase(&state.store, "prepared");
    Ok(blobs)
}

/// Native persistence exercises the same checkpoint and writer as a completed reply.
#[cfg(any(test, feature = "e2e"))]
pub(crate) fn seed_e2e_pending_save(state: &AppState, owner: &str) -> Result<(), CommandError> {
    seed_save_chat(
        state,
        owner,
        &["legacy", "reset", "partial", "pending", "discard"],
    )
}

#[cfg(test)]
pub(crate) fn seed_frozen_pending_save(state: &AppState, owner: &str) -> Result<(), CommandError> {
    seed_save_chat(state, owner, &["pending"])
}

#[cfg(any(test, feature = "e2e"))]
fn seed_save_chat(state: &AppState, owner: &str, cases: &[&str]) -> Result<(), CommandError> {
    use crate::domain::{
        DiscardedMemoryItem, DiscardedMemoryKind, MemorySaveSkipReason, MemoryUpdateResult,
        MemoryUpdateStatus,
    };
    let template = state
        .store
        .get_chat_in_loupist(owner, "chat-authoring")
        .map_err(map_store)?
        .ok_or_else(|| CommandError::internal("the authoring Chat is missing"))?;
    let (Some(user_template), Some(reply_template)) =
        (template.messages.first(), template.messages.get(1))
    else {
        return Err(CommandError::internal("the authoring Chat has no turn"));
    };
    let now = now_ms();
    let mut chat = template.clone();
    chat.id = "chat-pending-save".into();
    chat.title = "Pending save chat".into();
    chat.pi_session_id = uuid::Uuid::new_v4().to_string();
    chat.pi_session_cache = None;
    chat.versions.clear();
    chat.set_aside_memory.clear();
    chat.bot_memory = Default::default();
    chat.messages.clear();
    chat.created_at_ms = now - 20;
    chat.updated_at_ms = chat.created_at_ms;
    state.store.create_chat(&chat).map_err(map_store)?;
    for (i, case) in cases.iter().copied().enumerate() {
        let at = now - 19 + 2 * i as i64;
        let statement = match case {
            "pending" => "Compare guidance with the order book before trusting it.",
            "discard" => "Check export volumes before revising the shipping outlook.",
            "reset" => "Check the fleet age before projecting replacement orders.",
            "partial" => "Review cash collections alongside reported revenue.",
            "legacy" => "Distinguish a price estimate from a reported price.",
            _ => return Err(CommandError::invalid("Unknown persistence fixture case")),
        };
        let mut user = user_template.clone();
        user.id = format!("user-{case}-save");
        user.content = format!("Keep this research rule. {statement}");
        user.created_at_ms = at;
        let mut current = chat.clone();
        current.messages.push(user.clone());
        current.updated_at_ms = at;
        state
            .store
            .replace_chat(&chat, &current)
            .map_err(map_store)?;
        let mut reply = reply_template.clone();
        reply.id = format!("assistant-{case}-save");
        reply.content = format!("I reviewed this rule. {statement}");
        reply.created_at_ms = at + 1;
        reply.performance = Some(crate::commands::types::ChatPerformanceDto {
            setup_ms: 0,
            first_text_ms: None,
            answer_text_ms: None,
            generation_ms: 0,
            total_ms: 1,
            session_cache: crate::commands::types::ChatSessionCacheStatusDto::Cold,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            model_requests: None,
            cost_estimate: None,
        });
        reply.memory_update = Some(MemoryUpdateResult {
            status: MemoryUpdateStatus::NoChange,
            skip_reason: Some(if case == "reset" {
                MemorySaveSkipReason::PolicyChanged
            } else {
                MemorySaveSkipReason::Deadline
            }),
            discarded_memory_items: (case != "legacy").then(|| {
                vec![DiscardedMemoryItem {
                    kind: DiscardedMemoryKind::Principle,
                    title: statement.into(),
                    reason: None,
                }]
            }),
            commit_id: None,
            changes: Vec::new(),
            skipped_kinds: Vec::new(),
            setup: Vec::new(),
        });
        let mut saved = current.clone();
        saved.messages.push(reply.clone());
        saved.updated_at_ms = at + 1;
        if case == "legacy" {
            // The older receipt stored a skipped answer without a replay file.
            state
                .store
                .replace_chat(&current, &saved)
                .map_err(map_store)?;
            chat = saved;
            continue;
        }
        let mut principles = vec![StagedPrinciple {
            ack_ref: Some(format!("{case}-kept")),
            record_id: format!("rec_{}", uuid::Uuid::new_v4().simple()),
            expected_revision_id: None,
            input: crate::knowledge::PrincipleInput {
                statement: statement.into(),
                kind: None,
                title: None,
                why: None,
                example: None,
                origin: "chat".into(),
                origin_chat_id: Some(chat.id.clone()),
                origin_message_id: Some(user.id.clone()),
            },
        }];
        if case == "partial" {
            // An admitted replacement whose original revision has disappeared.
            let mut moved = principles[0].clone();
            moved.record_id = format!("rec_{}", uuid::Uuid::new_v4().simple());
            moved.expected_revision_id = Some(format!("rev_{}", uuid::Uuid::new_v4().simple()));
            moved.ack_ref = Some("partial-replacement".into());
            moved.input.statement = "Recheck the discontinued product line.".into();
            principles.push(moved);
        }
        let plan = StagedCommitV1 {
            update_memory: true,
            principles,
            started_at_ms: at,
            created_at_ms: at + 1,
            user_message_id: Some(user.id),
            surface: Some(crate::chat::surface::ChatSurface::Session),
            ..Default::default()
        };
        let witness = tickets::capture_witness(&state.store, owner, at).map_err(map_store)?;
        let prepared = prepare_live(
            state,
            &chat.id,
            owner,
            &format!("run-{case}-save"),
            &reply,
            &plan,
            &witness,
        )?;
        state
            .store
            .replace_chat_with(&current, &saved, |tx| {
                if !tickets::publish(tx, &prepared)? {
                    return Err(crate::store::StoreError::Conflict(
                        "fixture lost its ticket",
                    ));
                }
                match case {
                    "reset" => tickets::retire_in(tx, &prepared.header, "reset"),
                    "partial" => Ok(()),
                    _ => tickets::seed_dormant_in(tx, &prepared.header, now),
                }
            })
            .map_err(map_store)?;
        if case == "partial" {
            let replay = prepare_replay(state, &prepared.header)?;
            super::completion::apply_replay(state, &prepared.header, replay)?;
        }
        chat = state
            .store
            .get_chat_in_loupist(owner, &chat.id)
            .map_err(map_store)?
            .ok_or_else(|| CommandError::internal("Fixture Chat disappeared"))?;
    }
    tickets::reconcile(&state.store, owner, now).map_err(map_store)
}

#[cfg(test)]
mod format_tests {
    use super::*;

    #[test]
    fn pending_save_reads_legacy_and_ordered_handoffs() {
        let handoff = |key: &str| {
            serde_json::json!({
                "request": {"title": key, "question": key, "brief": "", "pins": [], "request_key": key},
                "run": {"model_profile_id": "fixture", "thinking_level": "off", "run_options": {},
                        "use_memory": true, "update_memory": true}
            })
        };
        let plan = StagedCommitV1 {
            update_memory: true,
            ..Default::default()
        };
        let mut manifest = serde_json::json!({"plan": plan, "ranges": []});
        let fields = manifest["plan"].as_object_mut().unwrap();
        fields.remove("handoffs");
        fields.insert("handoff".into(), handoff("original"));
        let decode = |manifest: &serde_json::Value| {
            let bytes = serde_json::to_vec(manifest).unwrap();
            let mut file = MAGIC_V1.to_vec();
            file.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            file.extend_from_slice(&bytes);
            StagedCommitV1::decode(&file, 1)
        };
        let legacy = decode(&manifest).unwrap();
        assert_eq!(legacy.handoffs[0].request.request_key, "original");
        let mut plan = legacy;
        plan.handoffs
            .push(serde_json::from_value(handoff("second")).unwrap());
        let file = plan.payload().unwrap().encode().unwrap();
        assert_eq!(
            StagedCommitV1::decode(&file, 2).unwrap().handoffs,
            plan.handoffs
        );
        manifest["plan"].as_object_mut().unwrap().remove("handoff");
        let limit = crate::commands::tool_executor::MAX_RESEARCH_HANDOFFS_PER_REPLY;
        let mut handoffs = (0..limit)
            .map(|index| handoff(&format!("child-{index}")))
            .collect::<Vec<_>>();
        manifest["plan"]["handoffs"] = serde_json::json!(handoffs);
        let decoded = decode(&manifest).unwrap();
        assert_eq!(decoded.handoffs.len(), limit);
        for (index, child) in decoded.handoffs.iter().enumerate() {
            assert_eq!(child.request.request_key, format!("child-{index}"));
        }
        handoffs.push(handoff("overflow"));
        manifest["plan"]["handoffs"] = serde_json::json!(handoffs);
        assert!(decode(&manifest).is_err());
    }

    #[test]
    fn lane_one_focus_and_watchlist_are_decoded_without_inventing_a_basis() {
        let plan = StagedCommitV1 {
            update_memory: true,
            setup: Some(StagedSetup {
                focus: Some("Old focus".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let mut manifest = serde_json::to_value(Manifest {
            plan: &plan,
            ranges: vec![],
        })
        .unwrap();
        let setup = manifest["plan"]["setup"].as_object_mut().unwrap();
        setup.remove("focus_basis");
        setup.remove("follow_bases");
        let metadata = serde_json::to_vec(&manifest).unwrap();
        let mut old = MAGIC_V1.to_vec();
        old.extend_from_slice(&(metadata.len() as u32).to_le_bytes());
        old.extend_from_slice(&metadata);
        let restored = StagedCommitV1::decode(&old, 1).unwrap().setup.unwrap();
        assert!(restored.focus_basis.is_none() && restored.follow_bases.is_empty());
        assert!(StagedCommitV1::decode(&old, 2).is_err());
        let current = plan.payload().unwrap().encode().unwrap();
        assert!(StagedCommitV1::decode(&current, 2).is_ok());
        assert!(StagedCommitV1::decode(&current, 1).is_err());
        assert!(StagedCommitV1::decode(&current, 3).is_err());
    }
}

#[cfg(test)]
#[test]
fn pending_save_alias_ranges_share_one_decoded_representation() {
    use std::sync::Arc;
    let bytes: Arc<[u8]> = vec![b'T'; MAX_SOURCE].into();
    let sources = (0..10)
        .map(|i| StagedSource {
            custom_origin: None,
            source_class: crate::knowledge::SourceClass::ToolResult,
            authorship: crate::knowledge::Authorship::Tool,
            title: "Filing".into(),
            bytes: bytes.clone(),
            media_type: "text/plain".into(),
            origin: "https://example.test/report".into(),
            coverage: "included_full".into(),
            chat_id: "chat-1".into(),
            request_ref: format!("save-{i}"),
            result_ref: format!("tool-{i}"),
            publication_time: None,
            provider_identity: "provider".into(),
            document_id: "filing".into(),
            material_role: "original".into(),
            provided: None,
            admitted: crate::knowledge::JobOrigin::Chat,
        })
        .collect();
    let plan = StagedCommitV1 {
        update_memory: true,
        sources,
        ..Default::default()
    };
    let packed = plan.payload().unwrap().encode().unwrap();
    assert!(packed.len() < MAX_SOURCE + 16 * 1024);
    let replay = StagedCommitV1::decode(&packed, 2).unwrap();
    assert_eq!(replay.sources.len(), 10);
    for (ordinal, source) in replay.sources.iter().enumerate() {
        assert_eq!(source.request_ref, format!("save-{ordinal}"));
        assert!(Arc::ptr_eq(&replay.sources[0].bytes, &source.bytes));
    }
}

#[cfg(test)]
#[test]
fn pending_manifest_excludes_omitted_source_and_read_bytes() {
    use crate::commands::tool_executor::AckedPayload;
    use std::sync::Arc;
    let forbidden: Arc<[u8]> = b"private representation that must not enter the file"
        .as_slice()
        .into();
    let source = StagedSource {
        custom_origin: None,
        source_class: crate::knowledge::SourceClass::ToolResult,
        authorship: crate::knowledge::Authorship::Tool,
        title: "Citation".into(),
        bytes: forbidden.clone(),
        media_type: "text/plain".into(),
        origin: "https://example.test/report".into(),
        coverage: "metadata_only".into(),
        chat_id: "chat".into(),
        request_ref: "save-ref".into(),
        result_ref: "result-ref".into(),
        publication_time: None,
        provider_identity: "provider".into(),
        document_id: "document".into(),
        material_role: "original".into(),
        provided: None,
        admitted: crate::knowledge::JobOrigin::Chat,
    };
    let read = StagedKnowledgeRead {
        read_ref: "read-ref".into(),
        scope: "source".into(),
        record_id: "record".into(),
        span_id: None,
        revision_id: "revision".into(),
        object_id: "object".into(),
        title: "Citation".into(),
        evidence_origin: None,
        payload: AckedPayload::Source {
            revision_digest: "revision".into(),
            capture_id: "capture".into(),
            representation_id: "representation".into(),
            bytes: forbidden.clone(),
            media_type: "text/plain".into(),
            selected_digest: "digest".into(),
            coverage: "omitted".into(),
            attribution: "provider".into(),
            publication_time: None,
            provided: None,
        },
    };
    let mut plan = StagedCommitV1 {
        update_memory: true,
        sources: vec![source],
        citation_reads: vec![read.clone()],
        context_reads: vec![read],
        ..Default::default()
    };
    let packed = plan.payload().unwrap().encode().unwrap();
    assert!(!packed
        .windows(forbidden.len())
        .any(|window| window == forbidden.as_ref()));
    let restored = StagedCommitV1::decode(&packed, 2).unwrap();
    assert!(restored.sources[0].bytes.is_empty());
    assert!(restored
        .citation_reads
        .iter()
        .chain(&restored.context_reads)
        .all(|read| matches!(&read.payload,AckedPayload::Source{bytes,..} if bytes.is_empty())));
    plan.taint.dont_save = true;
    assert!(plan.payload().is_err());
}

pub(super) fn connection_guards(
    state: &AppState,
    owner: &str,
    origins: std::collections::BTreeSet<&str>,
) -> Result<
    Option<Vec<tokio::sync::OwnedMutexGuard<crate::custom_connections::service::Service>>>,
    CommandError,
> {
    use crate::custom_connections::{service, ConnectionError};
    let mut guards = Vec::new();
    if !origins.is_empty() {
        let service = match service::for_state(state) {
            Ok(service) => service,
            Err(ConnectionError::Unavailable) => return Ok(None),
            Err(_) => return Err(CommandError::internal("Connection policy unavailable")),
        };
        for id in origins {
            let guard = match service.for_connection(id) {
                Ok(guard) => guard,
                Err(ConnectionError::InUse | ConnectionError::KeychainBusy) => {
                    return Err(CommandError::new(
                        "store_busy",
                        "Connection settings are busy",
                    ))
                }
                Err(ConnectionError::Configuration) => return Ok(None),
                Err(_) => return Err(CommandError::internal("Connection policy unavailable")),
            };
            if !guard
                .get(id, Some(owner))
                .is_ok_and(|c| c.enabled && !c.pending && !c.needs_review && !c.dont_save_to_memory)
            {
                return Ok(None);
            }
            guards.push(guard);
        }
    }
    Ok(Some(guards))
}
