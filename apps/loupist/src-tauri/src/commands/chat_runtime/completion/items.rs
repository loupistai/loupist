//! Every independently admissible change has its own SQLite savepoint.
//! Return values enter the final receipt only after RELEASE succeeds.
use super::*;
use crate::commands::types::{SaveItemOutcome, SaveItemStatus as Status};
use crate::commands::{knowledge as learning, tool_executor as tools};
use crate::domain::{
    DiscardedMemoryItem, DiscardedMemoryKind as Kind, MapKind, MemoryUpdateChange, SetupChange,
};
use crate::knowledge::{BlobStore, KnowledgeError};
use crate::store::{StoreError, StoreResult};
use rusqlite::Transaction;
use std::collections::BTreeSet;
use std::slice;

#[derive(Default)]
pub(super) struct Landed {
    pub outcomes: Vec<SaveItemOutcome>,
    pub changes: Vec<MemoryUpdateChange>,
    pub discarded: Vec<DiscardedMemoryItem>,
    pub skipped: Vec<MapKind>,
    pub setup: Vec<SetupChange>,
    pub assets: crate::commands::assets::TurnAssets,
    pub handoffs: Vec<crate::domain::ResearchSessionRef>,
    pub opened_handoffs: Vec<String>,
    pub follows_changed: bool,
    pub newly_followed_assets: BTreeSet<String>,
}

fn knowledge_error(error: KnowledgeError) -> CommandError {
    if let KnowledgeError::Sqlite(error) = &error {
        if learning::sqlite_is_busy(error) {
            return CommandError::new("store_busy", "Memory is busy");
        }
    }
    CommandError::new(error.code(), error.to_string())
}

impl Landed {
    pub fn outcome(&mut self, item_ref: &str, kind: Kind, title: &str, outcome: Status) {
        let ordinal = self
            .outcomes
            .iter()
            .filter(|item| item.item_ref == item_ref)
            .count() as u32;
        let title: String = title
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .take(160)
            .collect();
        self.outcomes.push(SaveItemOutcome {
            item_ref: item_ref.to_owned(),
            ordinal,
            kind,
            title: title.trim().to_owned(),
            outcome,
            target: None,
            revision: None,
        });
    }

    fn saved_changes(&mut self, changes: Vec<MemoryUpdateChange>) {
        if let (Some(item), Some(change)) = (self.outcomes.last_mut(), changes.first()) {
            item.target = Some(change.record_id.clone());
            if let Some(reference) = &change.knowledge {
                if !reference.record_id.is_empty() {
                    item.target = Some(reference.record_id.clone());
                }
                item.revision =
                    (!reference.revision_id.is_empty()).then(|| reference.revision_id.clone());
            }
        }
        self.changes.extend(changes);
    }

    fn last_status(&mut self, status: Status) {
        if let Some(item) = self.outcomes.last_mut() {
            item.outcome = status;
        }
    }

    pub(super) fn bounded_outcomes(&mut self) -> Vec<SaveItemOutcome> {
        const LIMIT: usize = 128;
        let items = std::mem::take(&mut self.outcomes);
        if items.len() <= LIMIT {
            return items;
        }
        let mut chosen = std::collections::BTreeSet::new();
        let mut kinds = Vec::new();
        for (i, item) in items.iter().enumerate() {
            if !kinds.contains(&item.kind) {
                kinds.push(item.kind);
                chosen.insert(i);
            }
        }
        for (i, item) in items.iter().enumerate() {
            if chosen.len() == LIMIT {
                break;
            }
            if !matches!(item.outcome, Status::Applied | Status::AlreadyKnown) {
                chosen.insert(i);
            }
        }
        for i in 0..items.len() {
            if chosen.len() == LIMIT {
                break;
            }
            chosen.insert(i);
        }
        items
            .into_iter()
            .enumerate()
            .filter_map(|(i, item)| chosen.contains(&i).then_some(item))
            .collect()
    }

    pub(super) fn policy_refusal(&mut self, item_ref: &str, kind: Kind, title: &str) {
        self.outcome(item_ref, kind, title, Status::Refused);
        self.refuse(kind, title, MemorySaveSkipReason::PolicyChanged);
    }

    pub fn refuse(&mut self, kind: Kind, title: &str, reason: MemorySaveSkipReason) {
        self.discarded.push(DiscardedMemoryItem {
            kind,
            title: title
                .chars()
                .map(|ch| if ch.is_control() { ' ' } else { ch })
                .take(crate::domain::MAX_DISCARDED_MEMORY_TITLE_CHARS)
                .collect::<String>()
                .trim()
                .to_owned(),
            reason: Some(reason),
        });
    }

    fn item<T>(
        &mut self,
        tx: &Transaction<'_>,
        item_ref: &str,
        kind: Kind,
        title: &str,
        apply: impl FnOnce() -> Result<T, CommandError>,
    ) -> StoreResult<Option<T>> {
        tx.execute_batch("SAVEPOINT memory_item")?;
        #[cfg(test)]
        crate::pending_crash_probe::at("group_started");
        match apply() {
            Ok(value) => {
                tx.execute_batch("RELEASE memory_item")?;
                #[cfg(test)]
                crate::pending_crash_probe::at("group_released");
                self.outcome(item_ref, kind, title, Status::Applied);
                Ok(Some(value))
            }
            Err(error) => {
                let reason = save_failure_cause(error.code.as_str());
                match reason {
                    MemorySaveSkipReason::Invalid | MemorySaveSkipReason::Conflict => {
                        tx.execute_batch("ROLLBACK TO memory_item; RELEASE memory_item")?;
                        let status = match error.code.as_str() {
                            "duplicate_principle" | "kind_already_known" => Status::AlreadyKnown,
                            "conflicting_dependency_revision" => Status::Dependent,
                            _ if reason == MemorySaveSkipReason::Conflict => Status::Moved,
                            _ => Status::Refused,
                        };
                        if status != Status::AlreadyKnown {
                            self.refuse(kind, title, reason);
                        }
                        self.outcome(item_ref, kind, title, status);
                        Ok(None)
                    }
                    MemorySaveSkipReason::StoreBusy => Err(StoreError::ChatSaveDeadline),
                    _ => Err(StoreError::SaveTransactionFailed),
                }
            }
        }
    }
}

pub(super) struct GroupContext<'a> {
    pub owner: &'a str,
    pub chat: &'a str,
    pub reply: &'a str,
    pub answer: &'a str,
    pub blobs: &'a BlobStore,
    pub catalog: &'a str,
    pub local_admission: bool,
}

pub(super) fn record_deliveries(
    tx: &Transaction<'_>,
    ctx: &GroupContext<'_>,
    out: &mut Landed,
    receipts: &[crate::domain::LensReceipt],
    plan: &StagedCommitV1,
) -> StoreResult<Vec<crate::domain::LensReceipt>> {
    let mut delivered = Vec::new();
    for delivery in receipts {
        let item_ref = if delivery.delivery == "exact_read" {
            plan.citation_reads
                .iter()
                .find(|r| {
                    r.record_id == delivery.record_id && r.revision_id == delivery.revision_id
                })
                .map(|r| r.read_ref.as_str())
                .unwrap_or(&delivery.record_id)
        } else {
            &delivery.record_id
        };
        if out
            .item(tx, item_ref, Kind::LensPage, &delivery.title, || {
                learning::memory_usage::persist_deliveries(
                    tx,
                    ctx.blobs,
                    ctx.owner,
                    ctx.chat,
                    ctx.reply,
                    slice::from_ref(delivery),
                    plan.created_at_ms,
                )
                .map_err(knowledge_error)
            })?
            .is_some()
        {
            delivered.push(delivery.clone());
        }
    }
    Ok(delivered)
}

pub(super) fn apply(
    tx: &Transaction<'_>,
    ctx: &GroupContext<'_>,
    plan: &StagedCommitV1,
    stage: &mut CommitStage,
) -> StoreResult<Landed> {
    let GroupContext {
        owner,
        chat,
        reply,
        answer,
        blobs,
        catalog,
        local_admission,
    } = *ctx;
    let time = plan.created_at_ms;
    let mut out = Landed::default();
    *stage = CommitStage::Research;
    for (index, pin) in plan.pins.iter().enumerate() {
        tx.execute("INSERT INTO main.knowledge_turn_pins(loupist_id,chat_id,turn_id,pin_index,pin_json) VALUES(?1,?2,?3,?4,?5)",
            rusqlite::params![owner,chat,reply,index as i64,serde_json::to_string(pin)?])?;
    }

    let mut landed_follows = std::collections::BTreeSet::new();
    if let Some(setup) = &plan.setup {
        *stage = CommitStage::Setup;
        for (asset, follow) in setup
            .unfollow
            .iter()
            .map(|asset| (asset, false))
            .chain(setup.follow.iter().map(|asset| (asset, true)))
        {
            let title = tools::watchlist_label(asset);
            if !local_admission {
                out.policy_refusal(
                    setup.ack_ref.as_deref().unwrap_or(&asset.asset_id),
                    Kind::Watchlist,
                    &title,
                );
                continue;
            }
            if let Some(change) = out.item(
                tx,
                setup.ack_ref.as_deref().unwrap_or(&asset.asset_id),
                Kind::Watchlist,
                &title,
                || {
                    let current = crate::store::user_context::follow_basis(
                        tx,
                        catalog,
                        owner,
                        &asset.asset_id,
                    )
                    .map_err(map_store)?;
                    if setup.follow_bases.get(&asset.asset_id) != Some(&current) {
                        return Err(CommandError::conflict("Watchlist changed"));
                    }
                    tools::commit_watch_item(tx, catalog, owner, asset, follow, time)
                        .map_err(map_store)
                },
            )? {
                if follow {
                    landed_follows.insert(asset.asset_id.as_str());
                }
                if let Some(change) = change {
                    if follow {
                        out.newly_followed_assets.insert(asset.asset_id.clone());
                    }
                    out.setup.push(change);
                    out.follows_changed = true;
                    if let Some(item) = out.outcomes.last_mut() {
                        item.target = Some(asset.asset_id.clone());
                        item.revision = Some(crate::store::user_context::follow_basis(
                            tx,
                            catalog,
                            owner,
                            &asset.asset_id,
                        )?);
                    }
                } else {
                    out.last_status(Status::AlreadyKnown);
                }
            }
        }
        let default_focus = setup
            .preset
            .and_then(|p| p.default_focus())
            .filter(|_| setup.focus_basis.as_deref() == Some(crate::util::sha256(b"").as_str()));
        let requested_focus = setup.focus.as_deref().or(default_focus);
        for (focus, preset, kind, title) in requested_focus
            .into_iter()
            .map(|text| (Some(text.to_owned()), None, Kind::ResearchFocus, text))
            .chain(
                setup
                    .preset
                    .iter()
                    .map(|preset| (None, Some(*preset), Kind::WorldVocabulary, preset.as_str())),
            )
        {
            if !local_admission {
                out.policy_refusal(setup.ack_ref.as_deref().unwrap_or(reply), kind, title);
                continue;
            }
            let op = tools::StagedSetup {
                focus,
                preset,
                user_message_id: setup.user_message_id.clone(),
                ..Default::default()
            };
            if let Some((changed, skipped)) = out.item(
                tx,
                setup.ack_ref.as_deref().unwrap_or(reply),
                kind,
                title,
                || {
                    if op.focus.is_some() {
                        let current = crate::store::loupist_profile_in(tx, owner)
                            .map_err(map_store)?
                            .focus;
                        if setup.focus_basis.as_deref()
                            != Some(crate::util::sha256(current.as_bytes()).as_str())
                        {
                            return Err(CommandError::conflict("Research focus changed"));
                        }
                    }
                    tools::commit_setup(tx, owner, chat, time, &op).map_err(map_store)
                },
            )? {
                if changed.is_empty() && skipped.is_empty() {
                    out.last_status(Status::AlreadyKnown);
                }
                if let Some(focus) = &op.focus {
                    if let Some(item) = out.outcomes.last_mut() {
                        item.target = Some(owner.to_owned());
                        item.revision = Some(crate::util::sha256(focus.as_bytes()));
                    }
                }
                out.setup.extend(changed);
                out.skipped.extend(skipped);
            }
        }
    }

    *stage = CommitStage::Research;
    let aliases = learning::current_paste_saves(&plan.sources)
        .map_err(|_| StoreError::Invalid("Invalid Source list".into()))?;
    let first_source_outcome = out.outcomes.len();
    let mut retained = Vec::new();
    let mut handled = std::collections::BTreeSet::new();
    let mut world = crate::knowledge::SourceEnqueueContext::default();
    for (_, source) in &aliases {
        if !handled.insert(&source.request_ref) {
            continue;
        }
        if source.chat_id != chat {
            out.outcome(
                &source.request_ref,
                Kind::Source,
                &source.title,
                Status::Refused,
            );
            out.refuse(
                Kind::Source,
                &source.title,
                MemorySaveSkipReason::PolicyChanged,
            );
            continue;
        }
        let one = [(source.request_ref.as_str(), *source)];
        // The first eligible Source may seal the empty World. Keep its cached
        // identity only when that item's savepoint releases successfully.
        let mut item_world = world.clone();
        if let Some(saved) =
            out.item(tx, &source.request_ref, Kind::Source, &source.title, || {
                learning::persist_source_group(tx, blobs, owner, reply, time, &one, &mut item_world)
            })?
        {
            world = item_world;
            out.saved_changes(saved.changes);
            if let Some((_, record)) = saved.retained.first() {
                retained.extend(
                    aliases
                        .iter()
                        .filter(|(_, canonical)| canonical.request_ref == source.request_ref)
                        .map(|(alias, _)| (alias.to_string(), record.clone())),
                );
            }
        }
    }
    for (alias, canonical) in &aliases {
        if *alias == canonical.request_ref {
            continue;
        }
        if let Some(original) = out
            .outcomes
            .iter()
            .find(|o| o.item_ref == canonical.request_ref)
            .cloned()
        {
            let status = if original.outcome == Status::Applied {
                Status::AlreadyKnown
            } else {
                original.outcome
            };
            out.outcome(alias, Kind::Source, &canonical.title, status);
            let last = out.outcomes.last_mut().expect("alias outcome");
            last.target = original.target;
            last.revision = original.revision;
        }
    }
    let source_order: std::collections::BTreeMap<_, _> = plan
        .sources
        .iter()
        .enumerate()
        .map(|(i, source)| (source.request_ref.as_str(), i))
        .collect();
    out.outcomes[first_source_outcome..].sort_by_key(|item| {
        source_order
            .get(item.item_ref.as_str())
            .copied()
            .unwrap_or(usize::MAX)
    });
    let reads = plan
        .citation_reads
        .iter()
        .chain(&plan.context_reads)
        .cloned()
        .collect::<Vec<_>>();
    if let Some(research) = &plan.research {
        let save = |research: &tools::StagedResearch| {
            learning::persist_research_group(
                tx,
                blobs,
                owner,
                chat,
                reply,
                time,
                &aliases,
                &retained,
                &reads,
                Some(research),
            )
        };
        if research.working_note.is_some() || research.journal.is_none() {
            let mut note = research.clone();
            note.journal = None;
            note.thesis_pair = None;
            let title = note
                .working_note
                .as_ref()
                .map_or("Saved work", |n| n.title.as_str());
            if let Some(changes) = out.item(
                tx,
                plan.note_delivery.as_deref().unwrap_or(reply),
                Kind::Note,
                title,
                || save(&note),
            )? {
                out.saved_changes(changes);
                if note.working_note.is_some() {
                    if let Some(item) = out.outcomes.last_mut() {
                        item.revision = item.target.clone();
                    }
                }
            }
        }
        if let Some(journal) = &research.journal {
            let mut entry = research.clone();
            entry.working_note = None;
            entry.previous_note_ids.clear();
            entry.source_reads.clear();
            entry.world_reads.clear();
            entry.lens_reads.clear();
            let result = out.item(
                tx,
                journal.ack_ref.as_deref().unwrap_or(reply),
                Kind::JournalEntry,
                &journal.judgment,
                || {
                    for part in [Some(journal), research.thesis_pair.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        if let Some((basis, _)) = &part.thesis {
                            if part.needs_follow {
                                if !landed_follows.contains(basis.asset_id.as_str()) {
                                    return Err(CommandError::new(
                                        "conflicting_dependency_revision",
                                        "Requested follow was not saved",
                                    ));
                                }
                            } else {
                                let current = crate::store::user_context::follow_basis(
                                    tx,
                                    catalog,
                                    owner,
                                    &basis.asset_id,
                                )
                                .map_err(map_store)?;
                                if part.expected_follow.as_ref() != Some(&current) {
                                    return Err(CommandError::conflict("Followed asset changed"));
                                }
                            }
                        }
                    }
                    save(&entry)
                },
            )?;
            if let Some(changes) = result {
                if let Some(pair) = &research.thesis_pair {
                    if let (Some(item), Some(target)) = (
                        out.outcomes.last_mut(),
                        changes.first().and_then(|c| c.knowledge.as_ref()),
                    ) {
                        item.target = Some(target.record_id.clone());
                        item.revision = Some(target.revision_id.clone());
                    }
                    out.outcome(
                        pair.ack_ref.as_deref().unwrap_or(reply),
                        Kind::JournalEntry,
                        &pair.judgment,
                        Status::Applied,
                    );
                    if let (Some(item), Some(target)) = (
                        out.outcomes.last_mut(),
                        changes.get(1).and_then(|c| c.knowledge.as_ref()),
                    ) {
                        item.target = Some(target.record_id.clone());
                        item.revision = Some(target.revision_id.clone());
                    }
                    out.changes.extend(changes);
                } else {
                    out.saved_changes(changes);
                }
            } else {
                if let Some(pair) = &research.thesis_pair {
                    out.outcome(
                        pair.ack_ref.as_deref().unwrap_or(reply),
                        Kind::JournalEntry,
                        &pair.judgment,
                        Status::Dependent,
                    );
                    out.refuse(
                        Kind::JournalEntry,
                        &pair.judgment,
                        MemorySaveSkipReason::Invalid,
                    );
                }
                out.skipped.push(MapKind {
                    name: crate::domain::SKIPPED_JOURNAL_SAVE.into(),
                    label: "Journal".into(),
                    label_ko: Some("저널".into()),
                });
            }
        }
    }
    *stage = CommitStage::Principles;
    for p in &plan.principles {
        if let Some(changes) = out.item(
            tx,
            p.ack_ref.as_deref().unwrap_or(&p.record_id),
            Kind::Principle,
            &p.input.display_title(),
            || learning::principles::persist_principles(tx, owner, slice::from_ref(p), time),
        )? {
            out.saved_changes(changes);
        }
    }
    let origin = crate::knowledge::lens_page::FilingOrigin::Turn {
        chat_id: chat.into(),
        message_id: reply.into(),
        user_message_id: plan.user_message_id.clone(),
        unattended: plan.unattended,
    };
    *stage = CommitStage::Lens;
    for filing in &plan.filings {
        for (op, kind, title) in filing.independent_ops(&reads) {
            let item_ref = filing.ack_ref.as_deref().unwrap_or(reply);
            if let Some((changes, pages)) = out.item(tx, item_ref, kind, &title, || {
                tools::commit_filings(
                    tx,
                    blobs,
                    owner,
                    &origin,
                    time,
                    slice::from_ref(&op),
                    &retained,
                )
                .map_err(knowledge_error)
            })? {
                out.outcomes.pop();
                let changed: std::collections::BTreeSet<_> = pages
                    .iter()
                    .filter(|p| p.changed)
                    .map(|p| p.record_id.clone())
                    .collect();
                for page in pages {
                    for step in &page.outcomes {
                        let status = match step.outcome.name() {
                            "already_known" => Status::AlreadyKnown,
                            "skipped_stale" => Status::Moved,
                            "refused_basis" => Status::Dependent,
                            _ if step.outcome.changed() => Status::Applied,
                            _ => Status::Refused,
                        };
                        let label = step.outcome.key().map_or_else(
                            || title.clone(),
                            |k| format!("{} · {}", page.title, k.as_str()),
                        );
                        if matches!(status, Status::Dependent | Status::Refused | Status::Moved) {
                            out.refuse(
                                kind,
                                &label,
                                if status == Status::Moved {
                                    MemorySaveSkipReason::Conflict
                                } else {
                                    MemorySaveSkipReason::Invalid
                                },
                            );
                        }
                        out.outcome(item_ref, kind, &label, status);
                        if !page.record_id.is_empty() {
                            let item = out.outcomes.last_mut().expect("inserted outcome");
                            item.target = Some(page.record_id.clone());
                            if !page.revision_id.is_empty() {
                                item.revision = Some(page.revision_id.clone());
                            }
                        }
                    }
                }
                out.changes.extend(
                    changes
                        .into_iter()
                        .filter(|c| changed.contains(&c.record_id)),
                );
            }
        }
    }
    *stage = CommitStage::Deliveries;
    let delivered = record_deliveries(tx, ctx, &mut out, &plan.lens_deliveries, plan)?;
    *stage = CommitStage::Citations;
    let linked: std::collections::BTreeSet<_> =
        learning::principles::answer_lens_links(answer).collect();
    for id in linked {
        let Some(rec) = plan.lens_deliveries.iter().find(|rec| rec.record_id == id) else {
            continue;
        };
        let receipts: Vec<_> = delivered
            .iter()
            .filter(|r| r.record_id == id)
            .cloned()
            .collect();
        let link = format!("[Lens](lens:{id})");
        let outcome = out.item(
            tx,
            &rec.record_id,
            Kind::LensApplication,
            &rec.title,
            || {
                if receipts.is_empty() {
                    return Err(CommandError::new(
                        "conflicting_dependency_revision",
                        "Lens delivery unavailable",
                    ));
                }
                learning::principles::persist_citations(
                    tx,
                    blobs,
                    owner,
                    reply,
                    &link,
                    learning::principles::CitationInputs {
                        reads: &plan.citation_reads,
                        lens_deliveries: &receipts,
                    },
                    time,
                )
                .map_err(knowledge_error)
            },
        )?;
        if outcome.is_some_and(|n| n > 0) {
            out.last_status(Status::Moved);
            out.refuse(
                Kind::LensApplication,
                &rec.title,
                MemorySaveSkipReason::Conflict,
            );
        }
    }
    *stage = CommitStage::Assets;
    for (title, thesis) in &plan.theses {
        if let Some(assets) = out.item(
            tx,
            thesis.ack_ref.as_deref().unwrap_or(&thesis.asset_id),
            Kind::Thesis,
            title,
            || {
                let current = crate::knowledge::assets::get_page(tx, owner, &thesis.asset_id)
                    .map_err(knowledge_error)?;
                if thesis.expected_revision.is_none()
                    || current.as_ref().map(|p| p.revision) != thesis.expected_revision
                {
                    return Err(CommandError::conflict("Asset thesis changed"));
                }
                crate::commands::assets::commit_turn(
                    tx,
                    owner,
                    chat,
                    reply,
                    time,
                    slice::from_ref(thesis),
                )
                .map_err(knowledge_error)
            },
        )? {
            if !assets.unsaved.is_empty() {
                out.last_status(Status::Moved);
                out.refuse(Kind::Thesis, title, MemorySaveSkipReason::Conflict);
            }
            if assets.unsaved.is_empty() {
                if let Some(item) = out.outcomes.last_mut() {
                    item.target = Some(thesis.asset_id.clone());
                    item.revision=tx.query_row("SELECT CAST(revision AS TEXT) FROM main.knowledge_asset_pages WHERE loupist_id=?1 AND asset_id=?2",rusqlite::params![owner,thesis.asset_id],|r|r.get(0))?;
                }
            }
            out.assets.crossed |= assets.crossed;
            out.assets.unsaved.extend(assets.unsaved);
        }
    }
    for (asset, read) in &plan.price_reads {
        let item_ref = read
            .ack_ref
            .as_deref()
            .unwrap_or(&read.price.dataset.dataset_id);
        let changed = out.item(tx, item_ref, Kind::PriceRead, &asset.name, || {
            apply_price(
                tx,
                catalog,
                owner,
                time,
                read,
                landed_follows.contains(asset.asset_id.as_str()),
            )
        })?;
        if let Some(changes) = changed {
            out.saved_changes(changes);
            if let Some(item) = out.outcomes.last_mut() {
                item.target = Some(asset.asset_id.clone());
                item.revision = tx.query_row(
                    "SELECT generation FROM main.knowledge_saved_price_reads WHERE loupist_id=?1 AND asset_id=?2",
                    rusqlite::params![owner,asset.asset_id], |r| r.get(0),
                )?;
            }
        }
    }
    *stage = CommitStage::Vocabulary;
    for record in &plan.vocabulary {
        for (title, op) in record.individual_kinds() {
            let item_ref = op
                .types
                .first()
                .map(|v| v.name.as_str())
                .or_else(|| op.relations.first().map(|v| v.name.as_str()))
                .unwrap_or(reply);
            if out
                .item(
                    tx,
                    record.ack_ref.as_deref().unwrap_or(item_ref),
                    Kind::WorldVocabulary,
                    &title,
                    || tools::commit_kind(tx, owner, chat, time, &op).map_err(knowledge_error),
                )?
                .is_none()
            {
                out.skipped.push(MapKind {
                    name: item_ref.to_owned(),
                    label: title,
                    label_ko: op
                        .types
                        .first()
                        .and_then(|v| v.labels.ko.clone())
                        .or_else(|| op.relations.first().and_then(|v| v.labels.ko.clone())),
                });
            }
        }
    }
    for staged in &plan.handoffs {
        *stage = CommitStage::Handoff;
        if local_admission {
            apply_handoff(&mut out, tx, owner, chat, plan, staged)?;
        } else {
            out.policy_refusal(
                &staged.request.request_key,
                Kind::ResearchHandoff,
                &staged.request.title,
            );
        }
    }
    Ok(out)
}

fn apply_price(
    tx: &Transaction<'_>,
    catalog: &str,
    owner: &str,
    time: i64,
    read: &crate::knowledge::assets::saved_read::StagedPriceRead,
    followed_this_turn: bool,
) -> Result<Vec<MemoryUpdateChange>, CommandError> {
    let asset = &read.asset_id;
    if read.needs_follow {
        if !followed_this_turn {
            return Err(CommandError::new(
                "conflicting_dependency_revision",
                "Requested follow did not land",
            ));
        }
    } else {
        let follow = crate::store::user_context::follow_basis(tx, catalog, owner, asset)
            .map_err(map_store)?;
        if read.expected_follow.as_ref() != Some(&follow) {
            return Err(CommandError::conflict("Watchlist changed"));
        }
    }
    let price_basis =
        crate::knowledge::assets::saved_read::basis(tx, owner, asset).map_err(knowledge_error)?;
    if read.expected.as_ref() != Some(&price_basis) {
        return Err(CommandError::conflict("Saved price read changed"));
    }
    // A successor in the same cache lineage leaves the admitted observation intact.
    for dataset in std::iter::once(&read.price.dataset).chain(read.history_dataset.as_ref()) {
        let valid: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM main.datasets WHERE loupist_id=?1 AND id=?2
             AND ((revision=?3 AND digest=?4) OR revision>?3))",
                rusqlite::params![owner, dataset.dataset_id, dataset.revision, dataset.digest],
                |r| r.get(0),
            )
            .map_err(|e| knowledge_error(e.into()))?;
        if !valid {
            return Err(CommandError::new(
                "conflicting_dependency_revision",
                "Cited price revision unavailable",
            ));
        }
    }
    let current = crate::store::user_context::catalog_asset(tx, catalog, owner, asset)
        .map_err(map_store)?
        .filter(|row| row.followed_at_ms.is_some())
        .ok_or_else(|| CommandError::conflict("The asset is no longer followed"))?;
    tools::commit_price_reads(tx, owner, time, [(&current, read)]).map_err(knowledge_error)
}

pub(super) fn apply_handoff(
    out: &mut Landed,
    tx: &Transaction<'_>,
    owner: &str,
    chat: &str,
    plan: &StagedCommitV1,
    staged: &crate::chat::handoff::StagedHandoff,
) -> StoreResult<()> {
    let time = plan.created_at_ms;
    if let Some((handoff, created)) = out.item(
        tx,
        &staged.request.request_key,
        Kind::ResearchHandoff,
        &staged.request.title,
        || {
            let user = plan
                .user_message_id
                .as_deref()
                .ok_or_else(|| CommandError::invalid("Original Bot request is unavailable"))?;
            crate::chat::handoff::commit_bot(
                tx,
                owner,
                staged,
                (chat, user),
                &plan.taint.restore(),
                time,
            )
            .map_err(map_store)
        },
    )? {
        if !created {
            out.last_status(Status::AlreadyKnown);
        }
        if created {
            out.opened_handoffs.push(handoff.chat_id.clone());
        }
        out.handoffs.push(crate::domain::ResearchSessionRef {
            handoff_id: handoff.id,
            chat_id: handoff.chat_id,
            title: handoff.title,
        });
    }

    Ok(())
}
