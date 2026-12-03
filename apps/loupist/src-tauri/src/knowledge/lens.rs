//! The one Lens page writer and its readers. `lens_page` decides what a filing
//! means; this module stores it: one head revision per page, an append-only
//! op log, links, anchors, growth events and the search index.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::authority::{require_edit, require_record, OwnedRecordState};
use super::canonical::{canonical_string, from_json, to_value};
use super::entity_codes::Codes;
use super::error::{KnowledgeError, KnowledgeResult};
use super::identity::entity_name_keys;
use super::lens_page::{
    apply_with_sections, links, op_texts, private_reference, section_digest, text_forbidden,
    world_link_ids, AnchorInput, ApplyContext, Basis, BasisChip, BasisRef, FiledOp, FiledPage,
    FilingOrigin, IdeaState, IdeaStatus, LensBody, LensKind, LensOp, OpOutcome, Origin, PageDelta,
    PageKind, PageSection, PageTarget, SectionEdit, SectionFiling, SectionKey, SectionRole,
    SectionState, TextField, TextRefusal,
};
use super::model::{
    mint_id, validate_knowledge_id, validate_loupist_id, validate_time, ClaimStatus, GraphClaim,
    GraphNode, RecordKind, TimePoint, WorldSnapshotBody, SUPERSEDED_BY_CLAIM, SUPERSEDED_BY_SPAN,
};
use super::revision::{load_revision, publish_revision, StoredRevision};

mod source_erasure;
pub(super) use source_erasure::erase_source_basis;

const HISTORY_LIMIT: usize = 20;
const LINK_LIMIT: usize = 64;

pub(super) fn fold_lens_title(title: &str) -> String {
    title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// The stored kind of a Lens record.
pub(super) fn lens_kind(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<LensKind> {
    let kind: Option<String> = tx
        .query_row(
            "SELECT kind FROM knowledge_lens_metadata WHERE record_id = ?1 AND loupist_id = ?2",
            params![record_id, loupist_id],
            |row| row.get(0),
        )
        .optional()?;
    kind.as_deref()
        .and_then(LensKind::parse)
        .ok_or(KnowledgeError::NotFound)
}

/// Whether an active page of `kind` already uses `title`.
pub(super) fn title_taken(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: LensKind,
    title: &str,
) -> KnowledgeResult<bool> {
    Ok(active_by_title(tx, loupist_id, kind, title)?.is_some())
}

fn active_by_title(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: LensKind,
    title: &str,
) -> KnowledgeResult<Option<String>> {
    Ok(tx
        .query_row(
            "SELECT record_id FROM knowledge_lens_metadata
             WHERE loupist_id = ?1 AND kind = ?2 AND title_fold = ?3 AND archived_at_ms IS NULL",
            params![loupist_id, kind.as_str(), fold_lens_title(title)],
            |row| row.get(0),
        )
        .optional()?)
}

pub(super) fn active_perspective(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<Option<String>> {
    Ok(tx
        .query_row(
            "SELECT record_id FROM knowledge_lens_metadata
             WHERE loupist_id = ?1 AND kind = 'perspective' AND archived_at_ms IS NULL",
            [loupist_id],
            |row| row.get(0),
        )
        .optional()?)
}

struct Loaded {
    record: OwnedRecordState,
    kind: LensKind,
    revision: Option<StoredRevision>,
    body: LensBody,
}

fn load(tx: &Transaction<'_>, loupist_id: &str, record_id: &str) -> KnowledgeResult<Loaded> {
    let record = require_record(tx, loupist_id, record_id)?;
    if record.kind != RecordKind::Lens {
        return Err(KnowledgeError::Invalid("record is not a Lens"));
    }
    let kind = lens_kind(tx, loupist_id, record_id)?;
    let revision = record
        .head_revision_id
        .as_deref()
        .map(|id| load_revision(tx, id))
        .transpose()?;
    let body = match (&revision, kind.page_kind()) {
        (Some(revision), _) => LensBody::from_payload(kind, from_json(revision.payload_json()?)?)?,
        (None, Some(page_kind)) => LensBody::empty(page_kind, 0),
        (None, None) => return Err(KnowledgeError::NotFound),
    };
    Ok(Loaded {
        record,
        kind,
        revision,
        body,
    })
}

/// Node ids, folded names and active claims of the Loupist's current World.
/// A name anchor binds through an exact folded spelling or stored alias, or
/// through one node's identifying codes. A shared entity key does not bind it.
#[derive(Default)]
struct WorldIndex {
    ids: BTreeSet<String>,
    names: BTreeMap<String, Option<String>>,
    labels: BTreeMap<String, String>,
    nodes: Vec<NodeIdentity>,
    active_claims: BTreeSet<String>,
    claims: BTreeMap<String, GraphClaim>,
}

struct NodeIdentity {
    id: String,
    keys: BTreeSet<String>,
    codes: Codes,
}

struct Spelling {
    codes: Codes,
}

/// The Loupist's current World snapshot, if one was published.
pub(super) fn world_body(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<Option<WorldSnapshotBody>> {
    let Some((record, _)) = world_head(tx, loupist_id)? else {
        return Ok(None);
    };
    super::world_store::load_body(tx, &record, super::world_store::Tier::All)
        .map(|(_, body)| Some(body))
}

fn world_index(tx: &Transaction<'_>, loupist_id: &str) -> KnowledgeResult<WorldIndex> {
    let mut index = WorldIndex::default();
    let Some(body) = world_body(tx, loupist_id)? else {
        return Ok(index);
    };
    index_nodes(&mut index, &body.nodes);
    let now = TimePoint::from_unix_ms(crate::local_time::now().timestamp_millis());
    index.active_claims = body
        .claims
        .iter()
        .filter(|claim| claim.is_current(&now))
        .map(|claim| claim.id.clone())
        .collect();
    index.claims = body
        .claims
        .into_iter()
        .map(|claim| (claim.id.clone(), claim))
        .collect();
    Ok(index)
}

/// The World a page read checks its sections against: only the claims its
/// sections cite, which is all [`reconcile_superseded`] looks up. They come
/// from the World tables when those mirror the head, else from the snapshot.
fn cited_claims(
    tx: &Transaction<'_>,
    loupist_id: &str,
    body: &LensBody,
) -> KnowledgeResult<WorldIndex> {
    let Some((record_id, _)) =
        super::world::reads::mirrored_head(tx, super::world::reads::Reader::LensPage, loupist_id)?
    else {
        return world_index(tx, loupist_id);
    };
    let cited: Vec<&str> = body
        .page()
        .into_iter()
        .flat_map(|page| &page.sections)
        .flat_map(|section| &section.basis.refs)
        .filter_map(|reference| match reference {
            BasisRef::Claim { claim_id } => Some(claim_id.as_str()),
            _ => None,
        })
        .collect();
    Ok(WorldIndex {
        claims: super::world_store::claims(tx, &record_id, cited)?,
        ..WorldIndex::default()
    })
}

/// The record and head revision of the Loupist's World, if one was published.
pub(super) fn world_head(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<Option<(String, String)>> {
    Ok(tx
        .query_row(
            "SELECT r.record_id, h.revision_id FROM knowledge_records r
             JOIN knowledge_record_heads h ON h.record_id = r.record_id
             WHERE r.owner_loupist_id = ?1 AND r.kind = 'world'",
            [loupist_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// Reads the current World through its identity index
/// ([`super::identity::WorldIdentity`]): the company keys of a node's name and
/// aliases, the component of nodes whose keys meet, and the companies whose
/// names may name a pending page's subject. Method learning reads it to see
/// when two nodes might spell one company and who a pending page is about.
/// None when no World was published. Its nodes are loaded once per revision.
pub(super) fn world_identity<R>(
    tx: &Transaction<'_>,
    loupist_id: &str,
    read: impl FnOnce(&mut super::identity::WorldIdentity) -> R,
) -> KnowledgeResult<Option<R>> {
    let Some((record, revision)) = world_head(tx, loupist_id)? else {
        return Ok(None);
    };
    super::identity::with_world_identity(
        loupist_id,
        &revision,
        || world_nodes(tx, &record, &revision),
        read,
    )
    .map(Some)
}

/// The full node catalog for matching names and symbols across the World.
pub(super) fn world_nodes(
    tx: &Transaction<'_>,
    record: &str,
    revision: &str,
) -> KnowledgeResult<Vec<GraphNode>> {
    if super::world::reads::stamped_head(tx, record, revision)? {
        return super::world::reads::nodes(tx, record);
    }
    let (head, body) = super::world_store::load_body(tx, record, super::world_store::Tier::Live)?;
    if head.revision_id != revision {
        return Err(KnowledgeError::NotFound);
    }
    Ok(body.nodes)
}

impl super::KnowledgeWrite<'_> {
    pub(crate) fn owned_world_nodes(&self, loupist_id: &str) -> KnowledgeResult<Vec<GraphNode>> {
        let Some(world) = super::catalog::world_record(self.tx, loupist_id)? else {
            return Ok(Vec::new());
        };
        let Some(revision) = world.revision_id else {
            return Ok(Vec::new());
        };
        world_nodes(self.tx, &world.record_id, &revision)
    }
}

fn index_nodes(index: &mut WorldIndex, nodes: &[GraphNode]) {
    for node in nodes {
        index.ids.insert(node.id.clone());
        index.labels.insert(node.id.clone(), node.name.clone());
        let mut keys = BTreeSet::new();
        for name in super::identity::spellings(node) {
            index
                .names
                .entry(fold_lens_title(name))
                .and_modify(|id| {
                    if id.as_deref() != Some(&node.id) {
                        *id = None;
                    }
                })
                .or_insert_with(|| Some(node.id.clone()));
            keys.extend(entity_name_keys(name));
        }
        let mut codes = Codes::of_node(
            &node.name,
            &node.kind,
            node.properties
                .iter()
                .map(|(key, value)| (key.as_str(), value)),
        );
        codes.add_spellings(node.aliases.iter().map(String::as_str));
        codes.add_names(super::world_entity_corrections::user_aliases(node));
        index.nodes.push(NodeIdentity {
            id: node.id.clone(),
            keys,
            codes,
        });
    }
}

fn spelling_of(name: &str) -> Spelling {
    Spelling {
        codes: Codes::of_name(name, "Organization"),
    }
}

fn spelling_matches(spelling: &Spelling, node: &NodeIdentity) -> bool {
    if spelling.codes.is_empty() || spelling.codes.market_split(&node.codes) {
        return false;
    }
    spelling.codes.joins(&node.codes)
}

/// The one node `name` is: its folded spelling or a stored alias, or the only
/// node whose identifying codes say so. A shared entity key does not bind a
/// node. Two matches bind nothing.
fn node_for_name(index: &WorldIndex, name: &str) -> Option<String> {
    let fold = fold_lens_title(name);
    if let Some(id) = index.names.get(&fold) {
        return id.clone();
    }
    let spelling = spelling_of(name);
    let mut hits: Vec<&str> = index
        .nodes
        .iter()
        .filter(|node| spelling_matches(&spelling, node))
        .map(|node| node.id.as_str())
        .collect();
    hits.sort_unstable();
    hits.dedup();
    (hits.len() == 1).then(|| hits[0].to_string())
}

/// Keys the user retired on this page and did not re-add since.
fn forgotten_keys(tx: &Transaction<'_>, record_id: &str) -> KnowledgeResult<BTreeSet<SectionKey>> {
    let mut statement = tx.prepare(
        "SELECT section_key, outcome FROM knowledge_lens_log
         WHERE record_id = ?1 AND origin = 'user' AND section_key IS NOT NULL
         ORDER BY created_at_ms, rowid",
    )?;
    let rows = statement.query_map([record_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut forgotten = BTreeSet::new();
    for row in rows {
        let (key, outcome) = row?;
        let Ok(key) = SectionKey::new(&key) else {
            continue;
        };
        match outcome.as_str() {
            "retired" => {
                forgotten.insert(key);
            }
            "added" | "replaced" => {
                forgotten.remove(&key);
            }
            _ => {}
        }
    }
    Ok(forgotten)
}

enum Resolved {
    Found(Box<Loaded>),
    /// No active page matched; the record is minted only once an op changes it.
    Pending {
        kind: PageKind,
        title: String,
        anchors: Vec<AnchorInput>,
    },
}

fn resolve_target(
    tx: &Transaction<'_>,
    loupist_id: &str,
    target: &PageTarget,
    world: &mut Option<WorldIndex>,
    admit: bool,
) -> KnowledgeResult<Resolved> {
    match target {
        PageTarget::Existing { record_id } => {
            let loaded = load(tx, loupist_id, record_id)?;
            if loaded.record.archived_at_ms.is_some() {
                return Err(KnowledgeError::Invalid(
                    "restore this page before filing to it",
                ));
            }
            Ok(Resolved::Found(Box::new(loaded)))
        }
        PageTarget::Create {
            kind,
            title,
            anchors,
        } => {
            if admit {
                refuse_existing_subject(tx, loupist_id, *kind, title, anchors, world)?;
            }
            Ok(match create_resolves_to(tx, loupist_id, *kind, title)? {
                Some(record_id) => Resolved::Found(Box::new(load(tx, loupist_id, &record_id)?)),
                None => Resolved::Pending {
                    kind: *kind,
                    title: title.trim().to_owned(),
                    anchors: anchors.clone(),
                },
            })
        }
    }
}

/// The existing page a delta targets when it was archived or removed: the
/// filed page with no outcomes yet.
fn inactive_target(
    tx: &Transaction<'_>,
    loupist_id: &str,
    target: &PageTarget,
) -> KnowledgeResult<Option<FiledPage>> {
    let PageTarget::Existing { record_id } = target else {
        return Ok(None);
    };
    let Some((title, kind, archived, revision_id)) = tx
        .query_row(
            "SELECT m.title, m.kind, m.archived_at_ms IS NOT NULL, h.revision_id
             FROM knowledge_lens_metadata m
             LEFT JOIN knowledge_record_heads h ON h.record_id = m.record_id
             WHERE m.record_id = ?1 AND m.loupist_id = ?2",
            params![record_id, loupist_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(None);
    };
    if !archived
        && !super::memory_controls::load(tx, loupist_id)?
            .removed
            .contains(record_id)
    {
        return Ok(None);
    }
    Ok(Some(FiledPage {
        record_id: record_id.clone(),
        revision_id: revision_id.unwrap_or_default(),
        title,
        kind: LensKind::parse(&kind).ok_or(KnowledgeError::NotFound)?,
        created: false,
        changed: false,
        outcomes: Vec::new(),
    }))
}

/// The active page an idempotent create lands on: the perspective, or the
/// page with the same kind and folded title. A subject spelled differently
/// is refused ([`refuse_existing_subject`]), not merged.
fn create_resolves_to(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: PageKind,
    title: &str,
) -> KnowledgeResult<Option<String>> {
    if kind == PageKind::Perspective {
        if let Some(found) = active_perspective(tx, loupist_id)? {
            return Ok(Some(found));
        }
    }
    active_by_title(tx, loupist_id, kind.lens_kind(), title)
}

struct StoredSubject {
    record_id: String,
    title: String,
    texts: Vec<String>,
    node_ids: BTreeSet<String>,
}

fn stored_subjects(tx: &Transaction<'_>, loupist_id: &str) -> KnowledgeResult<Vec<StoredSubject>> {
    let mut statement = tx.prepare(
        "SELECT m.record_id, m.title, a.node_id, a.name_fold
         FROM knowledge_lens_metadata m
         LEFT JOIN knowledge_lens_anchors a
           ON a.record_id = m.record_id AND a.role = 'subject'
         WHERE m.loupist_id = ?1 AND m.kind = 'subject' AND m.archived_at_ms IS NULL
         ORDER BY m.record_id",
    )?;
    let rows = statement.query_map([loupist_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut pages: BTreeMap<String, StoredSubject> = BTreeMap::new();
    for row in rows {
        let (record_id, title, node_id, name_fold) = row?;
        let page = pages
            .entry(record_id.clone())
            .or_insert_with(|| StoredSubject {
                record_id,
                title,
                texts: Vec::new(),
                node_ids: BTreeSet::new(),
            });
        if let Some(node_id) = node_id.filter(|id| !id.is_empty()) {
            page.node_ids.insert(node_id);
        }
        if let Some(name) = name_fold.filter(|name| !name.is_empty()) {
            page.texts.push(name);
        }
    }
    let mut pages: Vec<StoredSubject> = pages.into_values().collect();
    for page in &mut pages {
        page.texts.insert(0, page.title.clone());
    }
    Ok(pages)
}

/// The subject page `title` and `anchors` already are, by entity keys, codes
/// or a node's stored spellings. The same inputs resolve to the same page.
fn matching_subject(
    tx: &Transaction<'_>,
    loupist_id: &str,
    title: &str,
    anchors: &[AnchorInput],
    world: &mut Option<WorldIndex>,
) -> KnowledgeResult<Option<(String, String)>> {
    let pages = stored_subjects(tx, loupist_id)?;
    let index = ensure_world(tx, loupist_id, world)?;
    let mut texts = vec![title.to_string()];
    let mut nodes = BTreeSet::new();
    for anchor in anchors {
        match anchor {
            AnchorInput::Node { node_id } => {
                nodes.insert(node_id.clone());
            }
            AnchorInput::Name { name } => {
                if let Some(id) = node_for_name(index, name) {
                    nodes.insert(id);
                }
                texts.push(name.clone());
            }
        }
    }
    if let Some(id) = node_for_name(index, title) {
        nodes.insert(id);
    }
    let create_keys: BTreeSet<String> = texts
        .iter()
        .flat_map(|text| entity_name_keys(text))
        .collect();
    let create_codes: Vec<Codes> = texts
        .iter()
        .map(|text| Codes::of_name(text, "Organization"))
        .collect();
    Ok(pages.into_iter().find_map(|page| {
        page_matches(&page, index, &create_keys, &create_codes, &nodes)
            .then_some((page.record_id, page.title))
    }))
}

fn page_matches(
    page: &StoredSubject,
    index: &WorldIndex,
    create_keys: &BTreeSet<String>,
    create_codes: &[Codes],
    create_nodes: &BTreeSet<String>,
) -> bool {
    let mut page_nodes = page.node_ids.clone();
    for text in &page.texts {
        if let Some(id) = node_for_name(index, text) {
            page_nodes.insert(id);
        }
    }
    if create_nodes.iter().any(|id| page_nodes.contains(id)) {
        return true;
    }
    let mut page_keys = BTreeSet::new();
    let mut split = false;
    let mut joined = false;
    for text in &page.texts {
        page_keys.extend(entity_name_keys(text));
        let codes = Codes::of_name(text, "Organization");
        for create in create_codes {
            split |= create.market_split(&codes);
            joined |= !create.is_empty() && !codes.is_empty() && create.joins(&codes);
        }
    }
    for id in &page_nodes {
        let Some(node) = index.nodes.iter().find(|node| &node.id == id) else {
            continue;
        };
        page_keys.extend(node.keys.iter().cloned());
        for create in create_codes {
            split |= create.market_split(&node.codes);
            joined |= !create.is_empty() && create.joins(&node.codes);
        }
    }
    if split {
        return false;
    }
    joined || create_keys.iter().any(|key| page_keys.contains(key))
}

/// A subject create that is an existing subject under another spelling, or
/// that names a node a subject page already anchors. The same folded title
/// still lands on that page.
fn refuse_existing_subject(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: PageKind,
    title: &str,
    anchors: &[AnchorInput],
    world: &mut Option<WorldIndex>,
) -> KnowledgeResult<()> {
    if kind != PageKind::Subject {
        return Ok(());
    }
    if active_by_title(tx, loupist_id, kind.lens_kind(), title)?.is_some() {
        return Ok(());
    }
    if let Some((record_id, title)) = matching_subject(tx, loupist_id, title, anchors, world)? {
        return Err(KnowledgeError::ExistingPage { record_id, title });
    }
    Ok(())
}

fn ensure_world<'a>(
    tx: &Transaction<'_>,
    loupist_id: &str,
    world: &'a mut Option<WorldIndex>,
) -> KnowledgeResult<&'a WorldIndex> {
    if world.is_none() {
        *world = Some(world_index(tx, loupist_id)?);
    }
    Ok(world.as_ref().expect("world index loaded"))
}

fn create_page(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: PageKind,
    title: &str,
    anchors: &[AnchorInput],
    world: &mut Option<WorldIndex>,
    at_ms: i64,
) -> KnowledgeResult<Loaded> {
    let record_id = mint_id("rec");
    let lens_kind = kind.lens_kind();
    tx.execute(
        "INSERT INTO knowledge_records(record_id, kind, owner_loupist_id, title, created_at_ms) VALUES (?1, 'lens', ?2, ?3, ?4)",
        params![record_id, loupist_id, title, at_ms],
    )?;
    tx.execute(
        "INSERT INTO knowledge_lens_metadata (record_id, loupist_id, title, title_fold, kind, archived_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6)",
        params![record_id, loupist_id, title, fold_lens_title(title), lens_kind.as_str(), at_ms],
    )?;
    for anchor in anchors {
        let (node_id, name_fold) = match anchor {
            AnchorInput::Node { node_id } => {
                if !ensure_world(tx, loupist_id, world)?.ids.contains(node_id) {
                    return Err(KnowledgeError::Invalid(
                        "anchor names an unknown World node",
                    ));
                }
                (Some(node_id.clone()), String::new())
            }
            AnchorInput::Name { name } => {
                let fold = fold_lens_title(name);
                let node = node_for_name(ensure_world(tx, loupist_id, world)?, name);
                (node, fold)
            }
        };
        tx.execute(
            "INSERT OR IGNORE INTO knowledge_lens_anchors (loupist_id, record_id, role, node_id, name_fold, turn_id, created_at_ms)
             VALUES (?1, ?2, 'subject', ?3, ?4, NULL, ?5)",
            params![loupist_id, record_id, node_id, name_fold, at_ms],
        )?;
    }
    load(tx, loupist_id, &record_id)
}

/// Text policy for any text a page stores: private references never enter a
/// page, and a canonical record or revision id must belong to a Source or a
/// Lens page of this database. A World record or revision id, or an id this
/// database cannot identify, is forbidden. Another Loupist's Source or page
/// stays as an unresolved link.
pub(super) fn check_text(tx: &Transaction<'_>, kind: LensKind, text: &str) -> KnowledgeResult<()> {
    if text_forbidden(kind, text) || unknown_id(tx, text)? {
        return Err(KnowledgeError::LensBodyForbidden);
    }
    Ok(())
}

/// A canonical record or revision id in `text` that is not a Source or a Lens page.
fn unknown_id(tx: &Transaction<'_>, text: &str) -> KnowledgeResult<bool> {
    for record_id in super::lens_page::id_candidates(text, "rec_") {
        let found: Option<String> = tx
            .query_row(
                "SELECT kind FROM knowledge_records WHERE record_id = ?1",
                [&record_id],
                |row| row.get(0),
            )
            .optional()?;
        if !matches!(found.as_deref(), Some("source" | "lens")) {
            return Ok(true);
        }
    }
    for revision_id in super::lens_page::id_candidates(text, "rev_") {
        let found: Option<String> = tx
            .query_row(
                "SELECT m.kind FROM knowledge_record_revisions r
                 JOIN knowledge_records m ON m.record_id = r.record_id
                 WHERE r.revision_id = ?1",
                [&revision_id],
                |row| row.get(0),
            )
            .optional()?;
        if !matches!(found.as_deref(), Some("source" | "lens")) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The text policy for one text of a page of `kind`, with every `world:`
/// link the Markdown reader sees naming a node of this Loupist's World.
fn text_refusal(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: LensKind,
    text: &str,
    world: &mut Option<WorldIndex>,
) -> KnowledgeResult<Option<TextRefusal>> {
    if private_reference(text) || unknown_id(tx, text)? {
        return Ok(Some(TextRefusal::Private));
    }
    let world_links = world_link_ids(text);
    if world_links.is_empty() {
        return Ok(None);
    }
    if kind.is_portable() {
        return Ok(Some(TextRefusal::PortableWorldLink));
    }
    let index = ensure_world(tx, loupist_id, world)?;
    Ok(world_links
        .iter()
        .any(|id| !index.ids.contains(id))
        .then_some(TextRefusal::UnknownNode))
}

/// Every text of a delta the policy refuses, in field order: the create's
/// title and `about` nodes, then each op's texts.
fn text_refusals(
    tx: &Transaction<'_>,
    loupist_id: &str,
    kind: LensKind,
    delta: &PageDelta,
    world: &mut Option<WorldIndex>,
) -> KnowledgeResult<Vec<(TextField, TextRefusal)>> {
    let mut refusals = Vec::new();
    if let PageTarget::Create { title, anchors, .. } = &delta.target {
        if let Some(reason) = text_refusal(tx, loupist_id, kind, title, world)? {
            refusals.push((TextField::Title, reason));
        }
        for (index, anchor) in anchors.iter().enumerate() {
            if let AnchorInput::Node { node_id } = anchor {
                if !ensure_world(tx, loupist_id, world)?.ids.contains(node_id) {
                    refusals.push((TextField::About(index), TextRefusal::UnknownNode));
                }
            }
        }
    }
    for (index, op) in delta.ops.iter().enumerate() {
        for (field, text) in op_texts(op) {
            if let Some(reason) = text_refusal(tx, loupist_id, kind, text, world)? {
                refusals.push((TextField::Op(index, field), reason));
            }
        }
    }
    Ok(refusals)
}

/// What the writer will make of one delta, known before the reply commits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Screen {
    /// The active page a create resolves to.
    pub existing: Option<String>,
    /// Every text the policy refuses, in field order.
    pub refusals: Vec<(TextField, TextRefusal)>,
}

/// Screens one delta as the writer would see it now: the page a create
/// resolves to and the texts the policy refuses.
pub(super) fn screen(
    tx: &Transaction<'_>,
    loupist_id: &str,
    delta: &PageDelta,
) -> KnowledgeResult<Screen> {
    let mut world = None;
    let (kind, existing) = match &delta.target {
        PageTarget::Existing { record_id } => (lens_kind(tx, loupist_id, record_id)?, None),
        PageTarget::Create {
            kind,
            title,
            anchors,
        } => {
            refuse_existing_subject(tx, loupist_id, *kind, title, anchors, &mut world)?;
            (
                kind.lens_kind(),
                create_resolves_to(tx, loupist_id, *kind, title)?,
            )
        }
    };
    Ok(Screen {
        existing,
        refusals: text_refusals(tx, loupist_id, kind, delta, &mut world)?,
    })
}

/// Claim ids the delta's puts cite that the live World withdrew, disputed or
/// does not hold.
fn fallen_claims(
    tx: &Transaction<'_>,
    loupist_id: &str,
    ops: &[LensOp],
    world: &mut Option<WorldIndex>,
) -> KnowledgeResult<BTreeSet<String>> {
    let cited: BTreeSet<&str> = ops
        .iter()
        .filter_map(|op| match op {
            LensOp::Put { basis, .. } => Some(basis),
            _ => None,
        })
        .flat_map(|basis| &basis.refs)
        .filter_map(|reference| match reference {
            BasisRef::Claim { claim_id } => Some(claim_id.as_str()),
            _ => None,
        })
        .collect();
    if cited.is_empty() {
        return Ok(BTreeSet::new());
    }
    let index = ensure_world(tx, loupist_id, world)?;
    Ok(cited
        .into_iter()
        .filter(|id| {
            !index.active_claims.contains(*id)
                && index
                    .claims
                    .get(*id)
                    .is_none_or(|claim| claim.status != ClaimStatus::Active)
        })
        .map(str::to_owned)
        .collect())
}

/// Publication of the exact Source span cited on a page.
fn span_publication(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    span_id: &str,
) -> KnowledgeResult<Option<TimePoint>> {
    let publication: Option<String> = tx.query_row(
        "SELECT c.publication_time_json FROM knowledge_source_spans s
         JOIN knowledge_source_captures c ON c.record_id = s.record_id AND c.capture_id = s.capture_id
         JOIN knowledge_records r ON r.record_id = s.record_id
         WHERE r.owner_loupist_id = ?1 AND s.record_id = ?2 AND s.span_id = ?3",
        params![loupist_id, record_id, span_id],
        |row| row.get(0),
    ).optional()?.flatten();
    publication.as_deref().map(from_json).transpose()
}

/// The publication of the span that established an ending.
fn witness_publication(
    tx: &Transaction<'_>,
    loupist_id: &str,
    span_id: &str,
) -> KnowledgeResult<Option<TimePoint>> {
    let publication: Option<String> = tx
        .query_row(
            "SELECT c.publication_time_json FROM knowledge_source_spans s
             JOIN knowledge_source_captures c ON c.record_id = s.record_id AND c.capture_id = s.capture_id
             JOIN knowledge_records r ON r.record_id = s.record_id
             WHERE r.owner_loupist_id = ?1 AND s.span_id = ?2",
            params![loupist_id, span_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    publication.as_deref().map(from_json).transpose()
}

fn stale_basis(
    tx: &Transaction<'_>,
    loupist_id: &str,
    basis: &Basis,
    world: &WorldIndex,
    at: &TimePoint,
    removed: &BTreeSet<String>,
) -> KnowledgeResult<Vec<String>> {
    let mut stale = BTreeSet::new();
    for reference in &basis.refs {
        let BasisRef::Claim { claim_id } = reference else {
            continue;
        };
        let Some(claim) = world.claims.get(claim_id) else {
            continue;
        };
        if claim.status != ClaimStatus::Active || claim.is_current(at) {
            continue;
        }
        if claim.invalid_at.is_none() {
            continue;
        }
        let ender = claim.qualifier(SUPERSEDED_BY_CLAIM);
        let witness = claim.qualifier(SUPERSEDED_BY_SPAN);
        // A ref answers the ending only when it is the ending claim, the
        // witness span, or published after the witness: a ref of the same day
        // (the section's own earlier evidence) may not have known of it. The
        // effective date of the end says nothing about whether the ref knew.
        let witnessed = match witness {
            Some(span) => witness_publication(tx, loupist_id, span)?,
            None => None,
        };
        let mut answered = false;
        for reference in &basis.refs {
            let published = match reference {
                BasisRef::Claim { claim_id: other } if other != claim_id => {
                    if ender == Some(other.as_str()) {
                        answered = true;
                        break;
                    }
                    world
                        .claims
                        .get(other)
                        .and_then(|other| other.publication_time.clone())
                }
                BasisRef::Span {
                    record_id, span_id, ..
                } if !removed.contains(record_id) => {
                    if witness == Some(span_id.as_str()) {
                        answered = true;
                        break;
                    }
                    span_publication(tx, loupist_id, record_id, span_id)?
                }
                _ => None,
            };
            if published
                .as_ref()
                .zip(witnessed.as_ref())
                .is_some_and(|(time, witnessed)| {
                    witnessed.compare_at_common_precision(time) == Some(std::cmp::Ordering::Less)
                })
            {
                answered = true;
                break;
            }
        }
        if !answered {
            stale.insert(claim_id.clone());
        }
    }
    Ok(stale.into_iter().collect())
}

fn reconcile_superseded(
    tx: &Transaction<'_>,
    loupist_id: &str,
    body: &mut LensBody,
    world: &WorldIndex,
    at_ms: i64,
    previous: Option<&LensBody>,
) -> KnowledgeResult<Vec<SectionKey>> {
    let mut superseded = Vec::new();
    let Some(page) = body.page_mut() else {
        return Ok(superseded);
    };
    let at = TimePoint::from_unix_ms(at_ms);
    let controls = super::memory_controls::load(tx, loupist_id)?;
    for section in &mut page.sections {
        if matches!(section.state, SectionState::Contested { .. }) {
            continue;
        }
        let claim_ids = stale_basis(
            tx,
            loupist_id,
            &section.basis,
            world,
            &at,
            &controls.removed,
        )?;
        let state = if claim_ids.is_empty() {
            SectionState::Current
        } else {
            let prior = previous
                .and_then(LensBody::page)
                .and_then(|page| page.section(&section.key))
                .map_or(&section.state, |section| &section.state);
            let since_ms = match prior {
                SectionState::Superseded { since_ms, .. } => *since_ms,
                _ => at_ms,
            };
            SectionState::Superseded {
                since_ms,
                claim_ids,
            }
        };
        if state != section.state {
            if matches!(state, SectionState::Superseded { .. }) {
                superseded.push(section.key.clone());
            }
            section.state = state;
        }
    }
    Ok(superseded)
}

/// One op of a filing as the fold met it.
struct Step {
    outcome: OpOutcome,
    before: LensBody,
}

/// Folds ops one at a time, so each log row records the body its op found.
/// An op the text policy refused changes nothing.
fn fold(
    base: &LensBody,
    ops: &[LensOp],
    refused: &BTreeSet<usize>,
    declined: &BTreeMap<usize, OpOutcome>,
    ctx: &ApplyContext,
    sections: Option<&BTreeMap<usize, SectionFiling>>,
    grounded: bool,
) -> KnowledgeResult<(LensBody, Vec<Step>)> {
    let mut body = base.clone();
    let mut steps = Vec::with_capacity(ops.len());
    for (index, op) in ops.iter().enumerate() {
        if let Some(outcome) = declined.get(&index) {
            steps.push(Step {
                outcome: outcome.clone(),
                before: body.clone(),
            });
            continue;
        }
        if refused.contains(&index) {
            steps.push(Step {
                outcome: OpOutcome::RefusedText,
                before: body.clone(),
            });
            continue;
        }
        let section = sections.and_then(|sections| sections.get(&index));
        let (next, mut outcomes) = apply_with_sections(&body, [(op, section)], ctx, grounded)?;
        steps.push(Step {
            outcome: outcomes.pop().expect("one outcome per op"),
            before: std::mem::replace(&mut body, next),
        });
    }
    Ok((body, steps))
}

/// The only page writer. Resolves targets (idempotent create), folds every
/// delta with `apply`, publishes one revision per changed page, logs one row
/// per op, rebuilds links and mention anchors and emits one growth event per
/// changed page.
pub(super) fn file(
    tx: &Transaction<'_>,
    loupist_id: &str,
    origin: &FilingOrigin,
    deltas: Vec<PageDelta>,
    at_ms: i64,
) -> KnowledgeResult<Vec<FiledPage>> {
    file_impl(
        tx,
        loupist_id,
        origin,
        deltas,
        at_ms,
        FilingWrite {
            expected: None,
            undoes_op_id: None,
            sections: None,
            admit: true,
        },
    )
}

/// Writes pages the way a profile held them before subject admission. A create
/// that now resolves to an existing subject still lands as its own page.
#[cfg(test)]
pub(super) fn file_as_held(
    tx: &Transaction<'_>,
    loupist_id: &str,
    origin: &FilingOrigin,
    deltas: Vec<PageDelta>,
    at_ms: i64,
) -> KnowledgeResult<Vec<FiledPage>> {
    file_impl(
        tx,
        loupist_id,
        origin,
        deltas,
        at_ms,
        FilingWrite {
            expected: None,
            undoes_op_id: None,
            sections: None,
            admit: false,
        },
    )
}

/// Exact operation digests and missing Source dependencies for each page in a turn.
#[derive(Clone, Copy)]
pub(crate) struct FilingBases<'a> {
    pub(crate) operations: &'a [BTreeMap<usize, String>],
    pub(crate) dependencies: &'a [BTreeSet<usize>],
}

impl super::KnowledgeWrite<'_> {
    pub(crate) fn file_turn_sections(
        &self,
        loupist_id: &str,
        origin: &FilingOrigin,
        deltas: Vec<PageDelta>,
        at_ms: i64,
        sections: &[BTreeMap<usize, SectionFiling>],
        expected: FilingBases<'_>,
    ) -> KnowledgeResult<Vec<FiledPage>> {
        file_impl(
            self.tx,
            loupist_id,
            origin,
            deltas,
            at_ms,
            FilingWrite {
                undoes_op_id: None,
                sections: Some(sections),
                expected: Some(expected),
                admit: true,
            },
        )
    }
}

struct FilingWrite<'a> {
    expected: Option<FilingBases<'a>>,
    undoes_op_id: Option<&'a str>,
    sections: Option<&'a [BTreeMap<usize, SectionFiling>]>,
    /// A new create is refused when it is an existing subject. Seeding a
    /// profile that already held the page passes false.
    admit: bool,
}

fn file_impl(
    tx: &Transaction<'_>,
    loupist_id: &str,
    origin: &FilingOrigin,
    deltas: Vec<PageDelta>,
    at_ms: i64,
    write: FilingWrite<'_>,
) -> KnowledgeResult<Vec<FiledPage>> {
    let FilingWrite {
        expected,
        undoes_op_id,
        sections,
        admit,
    } = write;
    validate_loupist_id(loupist_id)?;
    validate_time(at_ms)?;
    for delta in &deltas {
        delta.validate()?;
    }
    let mut world: Option<WorldIndex> = None;
    let mut filed = Vec::with_capacity(deltas.len());
    for (index, delta) in deltas.into_iter().enumerate() {
        // The user acts on a page they see and must restore it first; any
        // other filer read the page earlier and only logs the refusal.
        if !matches!(origin, FilingOrigin::User { .. }) {
            if let Some(page) = inactive_target(tx, loupist_id, &delta.target)? {
                let mut outcomes = Vec::with_capacity(delta.ops.len());
                for op in &delta.ops {
                    outcomes.push(FiledOp {
                        op_id: log_op(
                            tx,
                            loupist_id,
                            &page.record_id,
                            op,
                            &OpOutcome::RefusedInactive,
                            None,
                            origin,
                            at_ms,
                            undoes_op_id,
                        )?,
                        outcome: OpOutcome::RefusedInactive,
                    });
                }
                filed.push(FiledPage { outcomes, ..page });
                continue;
            }
        }
        let resolved = match resolve_target(tx, loupist_id, &delta.target, &mut world, admit) {
            Err(KnowledgeError::ExistingPage { record_id, .. }) if expected.is_some() => {
                Resolved::Found(Box::new(load(tx, loupist_id, &record_id)?))
            }
            result => result?,
        };
        let (kind, base, record) = match &resolved {
            Resolved::Found(loaded) => {
                require_edit(&loaded.record, loupist_id)?;
                (
                    loaded.kind,
                    loaded.body.clone(),
                    Some(loaded.record.record_id.clone()),
                )
            }
            Resolved::Pending { kind, .. } => {
                (kind.lens_kind(), LensBody::empty(*kind, at_ms), None)
            }
        };
        // A refused title, or an unknown `about` node on a page about to be
        // minted, refuses the whole delta; any other refusal refuses its op.
        let refusals = text_refusals(tx, loupist_id, kind, &delta, &mut world)?;
        let refused: BTreeSet<usize> = if refusals.iter().any(|(field, _)| match field {
            TextField::Title => true,
            TextField::About(_) => record.is_none(),
            TextField::Op(..) => false,
        }) {
            (0..delta.ops.len()).collect()
        } else {
            refusals
                .iter()
                .filter_map(|(field, _)| match field {
                    TextField::Op(index, _) => Some(*index),
                    _ => None,
                })
                .collect()
        };
        let protected = match (&record, origin) {
            (
                Some(id),
                FilingOrigin::Turn {
                    unattended: true, ..
                },
            ) => user_edits(tx, id, None)?.into_keys().collect(),
            _ => BTreeSet::new(),
        };
        let ctx = ApplyContext {
            protected,
            origin: origin.section_origin(),
            at_ms,
            forgotten: match &record {
                Some(record_id) => forgotten_keys(tx, record_id)?,
                None => BTreeSet::new(),
            },
            add_only: record.is_some() && matches!(delta.target, PageTarget::Create { .. }),
            fallen_claims: fallen_claims(tx, loupist_id, &delta.ops, &mut world)?,
        };
        let mut declined = BTreeMap::new();
        if let Some(FilingBases {
            operations: basis,
            dependencies,
        }) = expected
        {
            for (op_index, op) in delta.ops.iter().enumerate() {
                if dependencies
                    .get(index)
                    .is_some_and(|missing| missing.contains(&op_index))
                {
                    if let Some(key) = op.key() {
                        declined.insert(op_index, OpOutcome::RefusedBasis { key: key.clone() });
                    }
                } else if matches!(op, LensOp::Summary { .. } | LensOp::IdeaStatus { .. })
                    && matches!(delta.target, PageTarget::Existing { .. })
                {
                    let delivered = basis.get(index).and_then(|fields| fields.get(&op_index));
                    let current = match &resolved {
                        Resolved::Found(loaded) => {
                            loaded.revision.as_ref().map(|r| &r.revision_digest)
                        }
                        Resolved::Pending { .. } => None,
                    };
                    if delivered.is_none() || delivered != current {
                        declined.insert(op_index, OpOutcome::SkippedStale { key: None });
                    }
                }
            }
        }
        let section_filing = sections.and_then(|sections| sections.get(index));
        // An evidence-backed section can be filed after the open question it
        // grounds. Only accepted puts can satisfy that condition.
        let (mut next, mut steps) = fold(
            &base,
            &delta.ops,
            &refused,
            &declined,
            &ctx,
            section_filing,
            true,
        )?;
        let grounded = |body: &LensBody| {
            body.page()
                .is_some_and(super::lens_page::Page::has_grounded_section)
        };
        if matches!(kind, LensKind::Subject | LensKind::Idea)
            && !grounded(&base)
            && !grounded(&next)
        {
            (next, steps) = fold(
                &base,
                &delta.ops,
                &refused,
                &declined,
                &ctx,
                section_filing,
                false,
            )?;
        }
        if record.is_none() && section_filing.is_some() && next.summary().trim().is_empty() {
            for step in &mut steps {
                if step.outcome.changed() {
                    step.outcome = OpOutcome::RefusedText;
                }
            }
        }
        if let Some(world) = &world {
            reconcile_superseded(tx, loupist_id, &mut next, world, at_ms, Some(&base))?;
        }
        let (loaded, created) = match resolved {
            Resolved::Found(loaded) => (*loaded, false),
            Resolved::Pending {
                kind,
                title,
                anchors,
            } => {
                // A create whose ops all refuse leaves no record behind.
                if !steps.iter().any(|step| step.outcome.changed()) {
                    filed.push(FiledPage {
                        record_id: String::new(),
                        revision_id: String::new(),
                        title,
                        kind: kind.lens_kind(),
                        created: false,
                        changed: false,
                        outcomes: steps
                            .into_iter()
                            .map(|step| FiledOp {
                                op_id: String::new(),
                                outcome: step.outcome,
                            })
                            .collect(),
                    });
                    continue;
                }
                (
                    create_page(tx, loupist_id, kind, &title, &anchors, &mut world, at_ms)?,
                    true,
                )
            }
        };
        let record_id = loaded.record.record_id.clone();
        let changed = created || next != base;
        let mut revision_id = loaded
            .revision
            .as_ref()
            .map(|revision| revision.revision_id.clone())
            .unwrap_or_default();
        if changed {
            let published = publish_revision(
                tx,
                &loaded.record,
                loupist_id,
                loaded.record.head_revision_id.as_deref(),
                &next.to_payload()?,
                &[],
                at_ms,
            )?;
            revision_id = published.revision_id.clone();
            let learned = matches!(
                origin,
                FilingOrigin::Turn { .. } | FilingOrigin::Learning { .. }
            );
            tx.execute(
                "UPDATE knowledge_lens_metadata SET updated_at_ms = ?1, learned = learned OR ?3 WHERE record_id = ?2",
                params![at_ms, record_id, learned],
            )?;
            replace_links(tx, loupist_id, &record_id, &next, at_ms)?;
            super::search_index::index_payload(
                tx,
                None,
                &record_id,
                &published.revision_id,
                RecordKind::Lens,
                &loaded.record.title,
                &next.to_payload()?,
            )?;
            let mut event = super::growth::GrowthEvent::new(
                loupist_id,
                &record_id,
                at_ms,
                if created {
                    "lens_created"
                } else {
                    "lens_revised"
                },
                origin.actor(),
                &loaded.record.title,
            );
            event.before_summary = (!created)
                .then(|| super::growth::one_line(&summary_or_title(&base, &loaded.record.title)));
            event.after_summary = Some(super::growth::one_line(&summary_or_title(
                &next,
                &loaded.record.title,
            )));
            event.origin = growth_origin(origin);
            event.origin_chat_id = origin.chat_id().map(str::to_owned);
            event.origin_message_id = origin.message_id().map(str::to_owned);
            event.insert(tx)?;
        }
        let mut filed_ops = Vec::with_capacity(steps.len());
        for (index, (op, step)) in delta.ops.iter().zip(&steps).enumerate() {
            let after = steps.get(index + 1).map_or(&next, |later| &later.before);
            let op_id = log_op(
                tx,
                loupist_id,
                &record_id,
                op,
                &step.outcome,
                Some((&step.before, after)),
                origin,
                at_ms,
                undoes_op_id,
            )?;
            filed_ops.push(FiledOp {
                op_id,
                outcome: step.outcome.clone(),
            });
        }
        filed.push(FiledPage {
            record_id,
            revision_id,
            title: loaded.record.title,
            kind: loaded.kind,
            created,
            changed,
            outcomes: filed_ops,
        });
    }
    Ok(filed)
}

fn summary_or_title(body: &LensBody, title: &str) -> String {
    let summary = body.summary();
    if summary.trim().is_empty() {
        title.to_owned()
    } else {
        summary
    }
}

fn growth_origin(origin: &FilingOrigin) -> Option<Value> {
    match origin {
        FilingOrigin::Learning { review_id } => {
            Some(json!({"kind": "learning_review", "reviewId": review_id}))
        }
        FilingOrigin::Import { pack } => Some(pack.clone()),
        FilingOrigin::Turn { unattended, .. } => {
            unattended.then(|| json!({"kind": "unattended_turn"}))
        }
        FilingOrigin::User { .. } => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn log_op(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    op: &LensOp,
    outcome: &OpOutcome,
    bodies: Option<(&LensBody, &LensBody)>,
    origin: &FilingOrigin,
    at_ms: i64,
    undoes_op_id: Option<&str>,
) -> KnowledgeResult<String> {
    let key = op.key();
    let section_of = |body: &LensBody| {
        key.and_then(|key| body.page().and_then(|page| page.section(key).cloned()))
    };
    let (before_digest, after_digest, before_json) = match (op, bodies) {
        (_, None) => (None, None, None),
        (LensOp::Put { .. } | LensOp::Retire { .. }, Some((before, after))) => {
            let previous = section_of(before);
            (
                previous.as_ref().map(section_digest),
                section_of(after).as_ref().map(section_digest),
                previous.map(|section| to_value(&section)).transpose()?,
            )
        }
        (LensOp::Summary { .. }, Some((before, _))) => (
            None,
            None,
            before.page().map(|page| json!({"summary": page.summary})),
        ),
        (LensOp::IdeaStatus { .. }, Some((before, _))) => (
            None,
            None,
            before.idea().map(|idea| json!({"status": idea.status})),
        ),
    };
    let op_id = mint_id("lop");
    tx.execute(
        "INSERT INTO knowledge_lens_log (op_id, loupist_id, record_id, op_json, outcome, section_key,
            before_digest, after_digest, before_json, origin, chat_id, message_id, created_at_ms, undoes_op_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            op_id,
            loupist_id,
            record_id,
            canonical_string(&to_value(op)?),
            outcome.name(),
            key.map(SectionKey::as_str),
            before_digest,
            after_digest,
            before_json.map(|value| canonical_string(&value)),
            origin.log_name(),
            origin.chat_id(),
            origin.message_id(),
            at_ms,
            undoes_op_id,
        ],
    )?;
    Ok(op_id)
}

/// A principle save through the same log, as a put of its statement.
#[allow(clippy::too_many_arguments)]
pub(super) fn log_principle(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    input: &super::principles::PrincipleInput,
    before: Option<&super::principles::Principle>,
    at_ms: i64,
) -> KnowledgeResult<String> {
    let op = LensOp::Put {
        key: SectionKey::new("statement")?,
        heading: "Statement".into(),
        markdown: input.statement.clone(),
        basis: Basis::default(),
        expected: None,
    };
    let outcome = if before.is_some() {
        OpOutcome::Replaced {
            key: SectionKey::new("statement")?,
        }
    } else {
        OpOutcome::Added {
            key: SectionKey::new("statement")?,
        }
    };
    let op_id = mint_id("lop");
    tx.execute(
        "INSERT INTO knowledge_lens_log (op_id, loupist_id, record_id, op_json, outcome, section_key,
            before_digest, after_digest, before_json, origin, chat_id, message_id, created_at_ms, undoes_op_id)
         VALUES (?1, ?2, ?3, ?4, ?5, 'statement', NULL, NULL, ?6, 'user', ?7, ?8, ?9, NULL)",
        params![
            op_id,
            loupist_id,
            record_id,
            canonical_string(&to_value(&op)?),
            outcome.name(),
            before
                .map(|p| canonical_string(&json!({"statement": p.statement, "why": p.why, "example": p.example}))),
            input.origin_chat_id,
            input.origin_message_id,
            at_ms,
        ],
    )?;
    Ok(op_id)
}

/// Rebuilds the link index and mention anchors of one page from its body.
fn replace_links(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    body: &LensBody,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let (lens, world) = links(body);
    tx.execute(
        "DELETE FROM knowledge_lens_links WHERE source_record_id = ?1",
        [record_id],
    )?;
    for target in lens {
        tx.execute(
            "INSERT INTO knowledge_lens_links (loupist_id, source_record_id, target_record_id) VALUES (?1, ?2, ?3)",
            params![loupist_id, record_id, target],
        )?;
    }
    tx.execute(
        "DELETE FROM knowledge_lens_anchors WHERE record_id = ?1 AND role = 'mention'",
        [record_id],
    )?;
    for node_id in world {
        tx.execute(
            "INSERT OR IGNORE INTO knowledge_lens_anchors (loupist_id, record_id, role, node_id, name_fold, turn_id, created_at_ms)
             VALUES (?1, ?2, 'mention', ?3, '', NULL, ?4)",
            params![loupist_id, record_id, node_id, at_ms],
        )?;
    }
    Ok(())
}

/// A principle carried in the envelope does not count as an answer that used
/// it. An exact read does. A citation is an applied anchor, counted apart
/// from these rows.
pub(super) fn delivery_counts_as_answer(kind: &str, delivery: &str) -> bool {
    kind != "principle" || delivery != "context"
}

/// A final-answer `lens:` link applied a page. World nodes of that turn are
/// recorded when the answer read any; a citation with none still counts once.
pub(super) fn record_applied(
    tx: &Transaction<'_>,
    loupist_id: &str,
    turn_id: &str,
    record_id: &str,
    node_ids: &BTreeSet<String>,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let nodes = if node_ids.is_empty() {
        vec![None]
    } else {
        node_ids.iter().map(String::as_str).map(Some).collect()
    };
    for node_id in nodes {
        tx.execute(
            "INSERT OR IGNORE INTO knowledge_lens_anchors (loupist_id, record_id, role, node_id, name_fold, turn_id, created_at_ms)
             VALUES (?1, ?2, 'applied', ?3, '', ?4, ?5)",
            params![loupist_id, record_id, node_id, turn_id, at_ms],
        )?;
    }
    Ok(())
}

/// Sections citing one of `claim_ids` become contested, one revision and one
/// `lens_contested` growth event per page. Returns how many pages changed.
/// Discovery calls this after every World publication; no op is logged
/// because the World, not an actor, changed the page.
pub(super) fn contest_pages(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_ids: &BTreeSet<String>,
    at_ms: i64,
) -> KnowledgeResult<usize> {
    change_world_pages(tx, loupist_id, claim_ids, at_ms, |body| {
        Ok((body.contest(claim_ids, at_ms), Vec::new()))
    })
    .map(|(contested, _)| contested)
}

pub(super) fn supersede_pages(
    tx: &Transaction<'_>,
    loupist_id: &str,
    ending_ids: &BTreeSet<String>,
    fallen: &BTreeSet<String>,
    at_ms: i64,
) -> KnowledgeResult<(usize, usize)> {
    let world = world_index(tx, loupist_id)?;
    let affected = ending_ids.union(fallen).cloned().collect();
    change_world_pages(tx, loupist_id, &affected, at_ms, |body| {
        let contested = body.contest(fallen, at_ms);
        let superseded = reconcile_superseded(tx, loupist_id, body, &world, at_ms, None)?;
        Ok((contested, superseded))
    })
}

fn section_state_claims(body: &LensBody, key: &SectionKey) -> Vec<String> {
    body.page()
        .and_then(|page| page.sections.iter().find(|section| &section.key == key))
        .map(|section| match &section.state {
            SectionState::Superseded { claim_ids, .. }
            | SectionState::Contested { claim_ids, .. } => claim_ids.clone(),
            SectionState::Current => Vec::new(),
        })
        .unwrap_or_default()
}

/// Claims newly attached by this transition. A later claim in the same section
/// must not replay the earlier claim's alert.
fn section_claim_origin(before: &LensBody, after: &LensBody, keys: &[SectionKey]) -> Value {
    let state = |body: &LensBody, key: &SectionKey| {
        body.page()
            .and_then(|page| page.sections.iter().find(|section| &section.key == key))
            .map(|section| std::mem::discriminant(&section.state))
    };
    let mut sections = serde_json::Map::new();
    for key in keys {
        // Only a transition of the same kind attached them before: a section
        // superseded by a claim that is then contested by it alerts for it.
        let prior: BTreeSet<_> = if state(before, key) == state(after, key) {
            section_state_claims(before, key).into_iter().collect()
        } else {
            BTreeSet::new()
        };
        let ids: Vec<_> = section_state_claims(after, key)
            .into_iter()
            .filter(|id| !prior.contains(id))
            .collect();
        sections.insert(key.as_str().to_owned(), json!(ids));
    }
    json!({ "sections": sections })
}

fn change_world_pages(
    tx: &Transaction<'_>,
    loupist_id: &str,
    claim_ids: &BTreeSet<String>,
    at_ms: i64,
    mut update: impl FnMut(&mut LensBody) -> KnowledgeResult<(Vec<SectionKey>, Vec<SectionKey>)>,
) -> KnowledgeResult<(usize, usize)> {
    if claim_ids.is_empty() {
        return Ok((0, 0));
    }
    let mut candidates = BTreeSet::new();
    let mut statement = tx.prepare(
        "SELECT m.record_id FROM knowledge_lens_metadata m
         JOIN knowledge_record_heads h ON h.record_id = m.record_id
         JOIN knowledge_record_revisions v ON v.revision_id = h.revision_id
         WHERE m.loupist_id = ?1 AND m.archived_at_ms IS NULL AND m.kind <> 'principle'
           AND instr(v.payload_json, ?2) > 0",
    )?;
    for claim_id in claim_ids {
        let rows =
            statement.query_map(params![loupist_id, claim_id], |row| row.get::<_, String>(0))?;
        for row in rows {
            candidates.insert(row?);
        }
    }
    drop(statement);
    let mut counts = [0, 0];
    for record_id in candidates {
        let loaded = load(tx, loupist_id, &record_id)?;
        let mut next = loaded.body.clone();
        let (contested, superseded) = update(&mut next)?;
        if next == loaded.body {
            continue;
        }
        // Capture the effective edit time before publishing can prune its revision.
        let updated_at = dated_update_time(tx, &record_id, at_ms, None, i64::MAX)?.unwrap_or(0);
        let payload = next.to_payload()?;
        let published = publish_revision(
            tx,
            &loaded.record,
            loupist_id,
            loaded.record.head_revision_id.as_deref(),
            &payload,
            &[],
            at_ms,
        )?;
        stamp_dated_update(tx, &record_id, &published.revision_id, updated_at)?;
        // Publishing drops the record's search documents; without this the
        // page stays out of `lens_search` until its next filing.
        super::search_index::index_payload(
            tx,
            None,
            &record_id,
            &published.revision_id,
            RecordKind::Lens,
            &loaded.record.title,
            &payload,
        )?;
        tx.execute(
            "UPDATE knowledge_lens_metadata SET updated_at_ms = ?1 WHERE record_id = ?2",
            params![at_ms, record_id],
        )?;
        for ((kind, changed), count) in [
            ("lens_contested", contested),
            ("lens_superseded", superseded),
        ]
        .into_iter()
        .zip(&mut counts)
        {
            if changed.is_empty() {
                continue;
            }
            let mut event = super::growth::GrowthEvent::new(
                loupist_id,
                &record_id,
                at_ms,
                kind,
                "processing",
                &loaded.record.title,
            );
            event.after_summary = Some(super::growth::one_line(
                &changed
                    .iter()
                    .map(SectionKey::as_str)
                    .collect::<Vec<_>>()
                    .join(", "),
            ));
            // Replay matches an asset by the claims each section cited when it
            // changed. A section-key summary alone cannot do that.
            event.origin = Some(section_claim_origin(&loaded.body, &next, &changed));
            event.insert(tx)?;
            *count += 1;
        }
    }
    Ok((counts[0], counts[1]))
}

/// Pending subject name anchors resolve when the World stores that spelling
/// or an identifying code of one node. A shared entity key does not store a
/// node. Returns how many gained a node. Discovery calls this after every
/// World publication.
pub(super) fn resolve_anchors(
    tx: &Transaction<'_>,
    loupist_id: &str,
    nodes: &[GraphNode],
    at_ms: i64,
) -> KnowledgeResult<usize> {
    let mut index = WorldIndex::default();
    index_nodes(&mut index, nodes);
    let mut statement = tx.prepare(
        "SELECT rowid, record_id, name_fold FROM knowledge_lens_anchors
         WHERE loupist_id = ?1 AND role = 'subject' AND node_id IS NULL AND name_fold <> ''",
    )?;
    let pending = statement
        .query_map([loupist_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let mut moves = Vec::new();
    let mut pages = BTreeSet::new();
    for (rowid, record, name_fold) in pending {
        let Some(node) = node_for_name(&index, &name_fold) else {
            continue;
        };
        // Preserve UPDATE OR IGNORE when the same anchor is already resolved.
        let duplicate:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_lens_anchors a
            JOIN knowledge_lens_anchors pending ON a.record_id=pending.record_id AND a.role=pending.role
                AND a.name_fold=pending.name_fold AND a.turn_id IS pending.turn_id
            WHERE pending.rowid=?1 AND a.node_id=?2)",params![rowid,node],|r|r.get(0))?;
        if !duplicate {
            pages.insert(record);
            moves.push((rowid, node));
        }
    }
    if !moves.is_empty() {
        super::entity_codes::repair::publish_lens_retargets(
            tx,
            loupist_id,
            &BTreeMap::new(),
            &pages,
            at_ms,
        )?;
        for (rowid, node) in &moves {
            tx.execute(
                "UPDATE knowledge_lens_anchors SET node_id=?1 WHERE rowid=?2",
                params![node, rowid],
            )?;
        }
    }
    Ok(moves.len())
}

/// Whether a live subject or idea page still has a subject anchor the World
/// has not confirmed. Method learning reads such a page against the Sources
/// it cites at read time, so a publication or a settled World job rechecks
/// while any exists.
pub(super) fn pending_subjects_exist(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM knowledge_lens_anchors a
            JOIN knowledge_lens_metadata m ON m.record_id = a.record_id
            WHERE a.loupist_id = ?1 AND a.role = 'subject' AND a.node_id IS NULL
              AND a.name_fold <> '' AND m.archived_at_ms IS NULL
              AND m.kind IN ('subject', 'idea'))",
        [loupist_id],
        |row| row.get(0),
    )?)
}

/// Whether a node that a confirmed subject anchor names spells itself
/// differently in `next` than in `previous`: another name or alias set, or
/// gone. Method learning keys a case by the World's current names, so such a
/// publication can split or fuse cases without resolving any anchor.
pub(super) fn subject_spellings_changed(
    tx: &Transaction<'_>,
    loupist_id: &str,
    previous: Option<&WorldSnapshotBody>,
    next: &WorldSnapshotBody,
) -> KnowledgeResult<bool> {
    let Some(previous) = previous else {
        return Ok(false);
    };
    let mut statement = tx.prepare(
        "SELECT DISTINCT node_id FROM knowledge_lens_anchors
         WHERE loupist_id = ?1 AND role = 'subject' AND node_id IS NOT NULL",
    )?;
    let confirmed: BTreeSet<String> = statement
        .query_map([loupist_id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    if confirmed.is_empty() {
        return Ok(false);
    }
    let spellings = |body: &WorldSnapshotBody| -> BTreeMap<String, (String, BTreeSet<String>)> {
        body.nodes
            .iter()
            .filter(|node| confirmed.contains(&node.id))
            .map(|node| {
                let aliases = super::identity::spellings(node)
                    .skip(1)
                    .map(str::to_owned)
                    .collect();
                (node.id.clone(), (node.name.clone(), aliases))
            })
            .collect()
    };
    Ok(spellings(previous) != spellings(next))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum AnchorRole {
    Subject,
    Mention,
    Applied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AnchorView {
    pub role: AnchorRole,
    pub node_id: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LensLinkView {
    pub record_id: String,
    pub title: String,
    pub kind: LensKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LensLogEntry {
    pub op_id: String,
    pub op: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub key: Option<String>,
    /// Section label at the time of this operation, for the user's history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub section_heading: Option<String>,
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub chat_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub message_id: Option<String>,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub undoes_op_id: Option<String>,
}

/// The user's own edit of a section, while it is the section's newest op.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct UserEdited {
    #[cfg_attr(test, ts(type = "number"))]
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SectionView {
    pub key: SectionKey,
    pub heading: String,
    pub markdown: String,
    pub digest: String,
    pub basis: Basis,
    pub chip: BasisChip,
    pub origin: Origin,
    pub contested: bool,
    pub contested_claim_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub role: Option<SectionRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub as_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional), ts(type = "number"))]
    pub since_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub claim_ids: Option<Vec<String>>,
    pub updated_at_ms: i64,
    /// The learning run that filed this section's newest op, while nothing changed it since.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub learned: Option<super::learned_marks::LearnedMark>,
    /// Set while the section's newest op is the user's own edit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub user_edited: Option<UserEdited>,
}

impl SectionView {
    fn of(section: &PageSection) -> Self {
        let (contested, contested_claim_ids, since_ms, claim_ids) = match &section.state {
            SectionState::Current => (false, Vec::new(), None, None),
            SectionState::Contested { claim_ids, .. } => (true, claim_ids.clone(), None, None),
            SectionState::Superseded {
                since_ms,
                claim_ids,
            } => (false, Vec::new(), Some(*since_ms), Some(claim_ids.clone())),
        };
        Self {
            key: section.key.clone(),
            heading: section.heading.clone(),
            markdown: section.markdown.clone(),
            digest: section_digest(section),
            basis: section.basis.clone(),
            chip: section.basis.chip(),
            origin: section.origin,
            contested,
            contested_claim_ids,
            role: section.role,
            as_of: section.as_of.clone(),
            since_ms,
            claim_ids,
            updated_at_ms: section.updated_at_ms,
            learned: None,
            user_edited: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LensBodyView {
    Principle {
        statement: String,
        why: String,
        example: String,
        origin: String,
    },
    Perspective {
        summary: String,
        sections: Vec<SectionView>,
    },
    Method {
        summary: String,
        sections: Vec<SectionView>,
    },
    Subject {
        summary: String,
        sections: Vec<SectionView>,
    },
    Idea {
        summary: String,
        sections: Vec<SectionView>,
        idea: IdeaState,
    },
}

impl LensBodyView {
    fn of(body: &LensBody) -> Self {
        let views = |page: &super::lens_page::Page| {
            page.sections
                .iter()
                .map(SectionView::of)
                .collect::<Vec<_>>()
        };
        match body {
            LensBody::Principle(p) => Self::Principle {
                statement: p.statement.clone(),
                why: p.why.clone().unwrap_or_default(),
                example: p.example.clone().unwrap_or_default(),
                origin: p.origin.clone(),
            },
            LensBody::Perspective(page) => Self::Perspective {
                summary: page.summary.clone(),
                sections: views(page),
            },
            LensBody::Method(page) => Self::Method {
                summary: page.summary.clone(),
                sections: views(page),
            },
            LensBody::Subject(page) => Self::Subject {
                summary: page.summary.clone(),
                sections: views(page),
            },
            LensBody::Idea(page, idea) => Self::Idea {
                summary: page.summary.clone(),
                sections: views(page),
                idea: idea.clone(),
            },
        }
    }

    fn with_user_edits(mut self, edits: &BTreeMap<String, i64>) -> Self {
        if let Self::Perspective { sections, .. }
        | Self::Method { sections, .. }
        | Self::Subject { sections, .. }
        | Self::Idea { sections, .. } = &mut self
        {
            for section in sections {
                section.user_edited = edits
                    .get(section.key.as_str())
                    .map(|at_ms| UserEdited { at_ms: *at_ms });
            }
        }
        self
    }

    pub fn sections(&self) -> &[SectionView] {
        match self {
            Self::Principle { .. } => &[],
            Self::Perspective { sections, .. }
            | Self::Method { sections, .. }
            | Self::Subject { sections, .. }
            | Self::Idea { sections, .. } => sections,
        }
    }

    /// The stored body behind this view, for rendering.
    pub fn to_body(&self) -> LensBody {
        let page = |summary: &str, sections: &[SectionView]| super::lens_page::Page {
            summary: summary.to_owned(),
            sections: sections
                .iter()
                .map(|section| PageSection {
                    key: section.key.clone(),
                    heading: section.heading.clone(),
                    markdown: section.markdown.clone(),
                    basis: section.basis.clone(),
                    role: section.role,
                    as_of: section.as_of.clone(),
                    origin: section.origin,
                    state: if section.contested {
                        SectionState::Contested {
                            since_ms: section.updated_at_ms,
                            claim_ids: section.contested_claim_ids.clone(),
                        }
                    } else if let (Some(since_ms), Some(claim_ids)) =
                        (section.since_ms, &section.claim_ids)
                    {
                        SectionState::Superseded {
                            since_ms,
                            claim_ids: claim_ids.clone(),
                        }
                    } else {
                        SectionState::Current
                    },
                    updated_at_ms: section.updated_at_ms,
                })
                .collect(),
        };
        match self {
            Self::Principle {
                statement,
                why,
                example,
                origin,
            } => LensBody::Principle(super::principles::PrincipleInput {
                kind: None,
                title: None,
                statement: statement.clone(),
                why: Some(why.clone()).filter(|t| !t.is_empty()),
                example: Some(example.clone()).filter(|t| !t.is_empty()),
                origin: origin.clone(),
                origin_chat_id: None,
                origin_message_id: None,
            }),
            Self::Perspective { summary, sections } => {
                LensBody::Perspective(page(summary, sections))
            }
            Self::Method { summary, sections } => LensBody::Method(page(summary, sections)),
            Self::Subject { summary, sections } => LensBody::Subject(page(summary, sections)),
            Self::Idea {
                summary,
                sections,
                idea,
            } => LensBody::Idea(page(summary, sections), idea.clone()),
        }
    }

    pub fn summary(&self) -> &str {
        match self {
            Self::Principle { statement, .. } => statement,
            Self::Perspective { summary, .. }
            | Self::Method { summary, .. }
            | Self::Subject { summary, .. }
            | Self::Idea { summary, .. } => summary,
        }
    }
}

/// One page as the bridge and the `lens_read` tool deliver it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PageRead {
    pub record_id: String,
    pub revision_id: String,
    pub revision_digest: String,
    pub kind: LensKind,
    pub title: String,
    pub archived: bool,
    pub paused: bool,
    pub learned: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub body: LensBodyView,
    /// Suggested section keys for this kind: an ordering hint, not a closed set.
    pub suggested_sections: Vec<String>,
    pub anchors: Vec<AnchorView>,
    pub links: Vec<LensLinkView>,
    pub backlinks: Vec<LensLinkView>,
    /// Newest first, at most 20.
    pub history: Vec<LensLogEntry>,
}

impl PageRead {
    /// The exact model-facing text; its digest binds a read receipt.
    pub fn delivery_text(&self) -> KnowledgeResult<String> {
        let mut document = to_value(self)?;
        // History labels can describe sections the user has forgotten.
        if let Some(history) = document["history"].as_array_mut() {
            for entry in history.iter_mut().filter_map(Value::as_object_mut) {
                entry.remove("sectionHeading");
            }
        }
        Ok(canonical_string(&document))
    }

    pub fn markdown(&self, with_keys: bool) -> String {
        super::lens_page::render_markdown(&self.title, &self.body.to_body(), with_keys)
    }
}

pub(super) fn read_page(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<PageRead> {
    read_page_with_state(tx, loupist_id, record_id, true).map(|(page, _)| page)
}

/// Record the effective edit time on this publication. World identity changes
/// advance it and automatic section-state changes carry it forward.
pub(super) fn stamp_dated_update(
    tx: &Transaction<'_>,
    record: &str,
    revision: &str,
    at_ms: i64,
) -> KnowledgeResult<()> {
    tx.execute(
        "UPDATE knowledge_revision_intervals
         SET lens_projection=json_set(COALESCE(lens_projection,'{}'),'$.effectiveUpdatedAtMs',?3)
         WHERE record_id=?1 AND revision_id=?2",
        params![record, revision, at_ms],
    )?;
    Ok(())
}

fn dated_update_time(
    tx: &Transaction<'_>,
    record: &str,
    until_ms: i64,
    log_end: Option<i64>,
    generation: i64,
) -> KnowledgeResult<Option<i64>> {
    // Old revisions lack an edit receipt. The event heuristic applies only
    // to those rows. Filing times remain bounded by the selected log position.
    Ok(tx.query_row(
        "SELECT MAX(at) FROM (
          SELECT MAX(created_at_ms) AS at FROM knowledge_lens_log
            WHERE record_id=?1 AND created_at_ms<=?2 AND rowid<=COALESCE(?3,9223372036854775807)
          UNION ALL SELECT MAX(COALESCE(i.lens_projection->>'$.effectiveUpdatedAtMs',r.created_at_ms))
            FROM knowledge_revision_intervals i JOIN knowledge_record_revisions r USING(record_id,revision_id)
            WHERE i.record_id=?1 AND i.first_generation<=?4 AND r.created_at_ms<=?2
              AND (i.lens_projection->>'$.effectiveUpdatedAtMs' IS NOT NULL OR NOT EXISTS (
                SELECT 1 FROM knowledge_growth_events e WHERE e.record_id=?1
                 AND e.at_ms=r.created_at_ms AND e.kind IN ('lens_contested','lens_superseded'))))",
        params![record, until_ms, log_end, generation],
        |row| row.get(0),
    )?)
}

/// Freeze the metadata that lives outside the immutable Lens payload, including
/// the ordered log at the moment this revision ceases to be the head.
pub(super) fn retain_page(
    tx: &Transaction<'_>,
    owner: &str,
    record: &str,
    revision: &str,
) -> KnowledgeResult<()> {
    let has_metadata: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_lens_metadata WHERE record_id=?1)",
        [record],
        |r| r.get(0),
    )?;
    if !has_metadata {
        return Ok(());
    }
    let (page, times) = read_page_with_state(tx, owner, record, false)?;
    let mut metadata = serde_json::to_value(&page)?;
    let mut marks = serde_json::Map::new();
    for section in page.body.sections() {
        if section.learned.is_some() || section.user_edited.is_some() {
            marks.insert(
                section.key.as_str().into(),
                serde_json::json!({"learned":section.learned,"userEdited":section.user_edited}),
            );
        }
    }
    let fields = metadata.as_object_mut().ok_or(super::call_read::EXPIRED)?;
    fields.insert("anchorTimes".into(), to_value(&times)?);
    fields.remove("body");
    fields.remove("history");
    fields.insert("sectionMarks".into(), Value::Object(marks));
    tx.execute(
        "UPDATE knowledge_revision_intervals
        SET lens_projection=json_set(?1,
            '$.effectiveUpdatedAtMs',lens_projection->>'$.effectiveUpdatedAtMs',
            '$.legacyIdentitySeq',lens_projection->>'$.legacyIdentitySeq')
        WHERE record_id=?2 AND revision_id=?3",
        params![metadata.to_string(), record, revision],
    )?;
    Ok(())
}

impl super::KnowledgeWrite<'_> {
    pub(crate) fn require_active_lens(&self, owner: &str, record: &str) -> KnowledgeResult<()> {
        let record = require_record(self.tx, owner, record)?;
        if record.kind != RecordKind::Lens || record.archived_at_ms.is_some() {
            return Err(KnowledgeError::NotFound);
        }
        Ok(())
    }

    /// Publication order breaks ties between revisions written at the same
    /// millisecond. Older K15 pages can still require dated log replay.
    pub(crate) fn lens_revision_at(
        &self,
        owner: &str,
        record: &str,
        until_ms: i64,
    ) -> KnowledgeResult<Option<String>> {
        let module = require_record(self.tx, owner, record)?;
        if module.kind != RecordKind::Lens {
            return Err(KnowledgeError::NotFound);
        }
        if self.lens_kind(owner, record)? == LensKind::Principle {
            return Ok(module.head_revision_id);
        }
        Ok(self.tx.query_row("SELECT i.revision_id FROM knowledge_revision_intervals i JOIN knowledge_record_revisions r USING(record_id,revision_id)
            WHERE i.record_id=?1 AND (r.created_at_ms<=?2 OR i.first_generation=0) ORDER BY i.first_generation DESC LIMIT 1",params![record,until_ms],|r|r.get(0)).optional()?)
    }

    pub(crate) fn read_page_revision(
        &self,
        owner: &str,
        record: &str,
        revision: &str,
    ) -> KnowledgeResult<PageRead> {
        let module = require_record(self.tx, owner, record)?;
        super::memory_controls::require_delivery(self.tx, owner, record)?;
        if module.archived_at_ms.is_some() {
            return Err(KnowledgeError::NotFound);
        }
        if module.head_revision_id.as_deref() == Some(revision) {
            return read_page(self.tx, owner, record);
        }
        self.retained_page(owner, record, revision, None)
    }

    fn retained_page(
        &self,
        owner: &str,
        record: &str,
        revision: &str,
        until: Option<i64>,
    ) -> KnowledgeResult<PageRead> {
        let (json,end):(String,i64)=self.tx.query_row("SELECT lens_projection,lens_log_end FROM knowledge_revision_intervals
            WHERE record_id=?1 AND revision_id=?2 AND end_generation IS NOT NULL AND lens_projection IS NOT NULL",
            params![record,revision],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(super::call_read::EXPIRED)?;
        let saved = load_revision(self.tx, revision)?;
        let kind = lens_kind(self.tx, owner, record)?;
        let body = LensBody::from_payload(kind, from_json(saved.payload_json()?)?)?;
        let mut body = serde_json::to_value(LensBodyView::of(&body))?;
        let mut metadata: Value = from_json(&json)?;
        let fields = metadata.as_object_mut().ok_or(super::call_read::EXPIRED)?;
        if let Some(marks) = fields.remove("sectionMarks") {
            for section in body
                .get_mut("sections")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                if let Some(mark) = section["key"].as_str().and_then(|key| marks.get(key)) {
                    for name in ["learned", "userEdited"] {
                        if !mark[name].is_null() {
                            section[name] = mark[name].clone();
                        }
                    }
                }
            }
        }
        fields.insert("body".into(), body);
        fields.insert(
            "history".into(),
            serde_json::to_value(history_until(self.tx, record, HISTORY_LIMIT, end)?)?,
        );
        let times = fields
            .remove("anchorTimes")
            .map(serde_json::from_value::<Vec<i64>>)
            .transpose()?;
        let mut page: PageRead = serde_json::from_value(metadata)?;
        if saved.record_id != record
            || page.record_id != record
            || page.revision_id != revision
            || page.revision_digest != saved.revision_digest
            || page.kind != kind
        {
            return Err(super::call_read::EXPIRED);
        }
        if let Some(until) = until {
            if let Some(times) = times {
                filter_anchor_times(&mut page, times, until)?;
            } else {
                // Old retained snapshots predate anchorTimes. Subject anchors are
                // created with the page. An applied anchor needs its own dated receipt.
                let references =
                    super::world_entity_corrections::DatedReferences::load(self.tx, owner, until)?;
                let mut kept = Vec::new();
                for anchor in std::mem::take(&mut page.anchors) {
                    if anchor.role == AnchorRole::Applied {
                        let known = match anchor.node_id.as_deref() {
                            Some(node) => references.anchored_pages(self.tx, owner, node, until)?,
                            None => None,
                        };
                        let eligible = if let Some(known) = known {
                            known.contains(&(record.to_owned(), "applied".to_owned()))
                        } else {
                            self.tx.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_lens_anchors
                                WHERE loupist_id=?1 AND record_id=?2 AND role='applied' AND node_id IS ?3 AND created_at_ms<=?4)",
                                params![owner,record,anchor.node_id,until], |row| row.get(0))?
                        };
                        if !eligible {
                            continue;
                        }
                    }
                    kept.push(anchor);
                }
                page.anchors = kept;
            }
        }
        Ok(page)
    }
}

impl super::KnowledgeWrite<'_> {
    #[cfg(test)]
    pub(crate) fn read_lens_page_for_cutoff(
        &self,
        loupist_id: &str,
        record_id: &str,
    ) -> KnowledgeResult<PageRead> {
        read_page_with_state(self.tx, loupist_id, record_id, false).map(|(page, _)| page)
    }

    /// Select a retained publication first. Only the imported Knowledge 15 head
    /// (generation zero) can represent pre-membership filing history.
    pub(crate) fn read_lens_page_as_of(
        &self,
        owner: &str,
        record: &str,
        until_ms: i64,
        replayed: Option<&super::world_changes::LensReplay>,
    ) -> KnowledgeResult<PageRead> {
        let revision = self
            .lens_revision_at(owner, record, until_ms)?
            .ok_or(super::call_read::EXPIRED)?;
        self.read_dated_lens_revision(owner, record, &revision, until_ms, replayed)
    }

    pub(crate) fn read_dated_lens_revision(
        &self,
        owner: &str,
        record: &str,
        revision: &str,
        until_ms: i64,
        replayed: Option<&super::world_changes::LensReplay>,
    ) -> KnowledgeResult<PageRead> {
        let module = require_record(self.tx, owner, record)?;
        let kind = self.lens_kind(owner, record)?;
        let (published, generation, log_end): (i64, i64, Option<i64>) = self.tx
            .query_row(
                "SELECT r.created_at_ms, i.first_generation, i.lens_log_end
                 FROM knowledge_revision_intervals i JOIN knowledge_record_revisions r USING(record_id,revision_id)
                 WHERE i.record_id=?1 AND i.revision_id=?2",
                params![record, revision],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or(super::call_read::EXPIRED)?;
        let published_later = kind != LensKind::Principle && published > until_ms;
        if published_later && generation != 0 {
            return Err(super::call_read::EXPIRED);
        }
        let until = (kind != LensKind::Principle).then_some(until_ms);
        let head = module.head_revision_id.as_deref() == Some(revision);
        let mut page = if head {
            let (mut page, times) = read_page_with_state(self.tx, owner, record, false)?;
            if let Some(until) = until {
                filter_anchor_times(&mut page, times, until)?;
            }
            page
        } else {
            self.retained_page(owner, record, revision, until)?
        };
        if kind == LensKind::Principle {
            return Ok(page);
        }
        if page.created_at_ms > until_ms {
            return Err(super::call_read::EXPIRED);
        }
        if generation == 0 {
            self.project_imported_page(owner, &mut page, until_ms, published_later, log_end)?;
        }
        page.updated_at_ms = dated_update_time(self.tx, record, until_ms, log_end, generation)?
            .unwrap_or(page.created_at_ms)
            .max(page.created_at_ms);
        // After a reading the cutoff does not know, the dated events follow the
        // full World's history: the replay's transitions decide from then on.
        if let Some(replayed) = replayed {
            let sections = match &mut page.body {
                LensBodyView::Perspective { sections, .. }
                | LensBodyView::Method { sections, .. }
                | LensBodyView::Subject { sections, .. }
                | LensBodyView::Idea { sections, .. } => sections,
                LensBodyView::Principle { .. } => return Ok(page),
            };
            for section in sections.iter_mut() {
                let state =
                    replayed.state_at(self.tx, &page.record_id, section.key.as_str(), until_ms)?;
                let (contested, contested_claim_ids, since_ms, claim_ids) = match state {
                    SectionState::Current => (false, Vec::new(), None, None),
                    // As `SectionView::of` shows it: a contested section names
                    // its claims once and carries no superseded fields.
                    SectionState::Contested { claim_ids, .. } => (true, claim_ids, None, None),
                    SectionState::Superseded {
                        since_ms,
                        claim_ids,
                    } => (false, Vec::new(), Some(since_ms), Some(claim_ids)),
                };
                section.contested = contested;
                section.contested_claim_ids = contested_claim_ids;
                section.since_ms = since_ms;
                section.claim_ids = claim_ids;
            }
        }
        Ok(page)
    }

    // Generation zero is the single head imported from Knowledge 15. Its filing
    // log is the only record of earlier text. Cap replay at that head's own log.
    fn project_imported_page(
        &self,
        owner: &str,
        page: &mut PageRead,
        until_ms: i64,
        roll_back: bool,
        log_end: Option<i64>,
    ) -> KnowledgeResult<()> {
        let record = page.record_id.as_str();
        let revision = page.revision_id.as_str();
        let saved = load_revision(self.tx, revision)?;
        let mut body = LensBody::from_payload(page.kind, from_json(saved.payload_json()?)?)?;
        if roll_back {
            page_as_of(self.tx, record, &mut body, until_ms, log_end)?;
        }
        let (lens, world) = links(&body);
        let mut ids = world.clone();
        ids.extend(page.anchors.iter().filter_map(|a| a.node_id.clone()));
        // Only legacy identity rewrites can make the imported baseline unsafe
        // to replay. For an older import with no recorded boundary, a World
        // read position still proves that later decisions were versioned.
        if !ids.is_empty() {
            let ambiguous: bool = self.tx.query_row(
                "WITH legacy AS (
                   SELECT r.record_id, COALESCE(b.lens_projection->>'$.legacyIdentitySeq',
                        (SELECT MIN(p.seq) FROM knowledge_read_positions p WHERE p.world_record_id=r.record_id),
                        9223372036854775807) AS seq
                   FROM knowledge_records r CROSS JOIN knowledge_revision_intervals b
                   WHERE r.owner_loupist_id=?1 AND r.kind='world' AND b.record_id=?4 AND b.first_generation=0
                 )
                 SELECT EXISTS(SELECT 1 FROM knowledge_world_identity_log i
                 JOIN legacy l ON l.record_id=i.world_record_id
                 WHERE i.kind='merged'
                   AND ((i.at_ms>?2 AND i.seq<=l.seq) OR (i.undone_at_ms>?2 AND i.undone_seq<=l.seq))
                   AND (i.survivor_node_id IN (SELECT value FROM json_each(?3)) OR
                        i.absorbed_node_id IN (SELECT value FROM json_each(?3))))",
                params![owner, until_ms, serde_json::to_string(&ids)?, record],
                |r| r.get(0),
            )?;
            if ambiguous {
                return Err(super::call_read::EXPIRED);
            }
        }
        if !roll_back {
            return Ok(());
        }
        let learned = page
            .body
            .sections()
            .iter()
            .filter_map(|section| {
                section
                    .learned
                    .as_ref()
                    .filter(|mark| mark.at_ms <= until_ms)
                    .map(|mark| (section.key.as_str().to_owned(), mark.clone()))
            })
            .collect();
        page.body = LensBodyView::of(&body)
            .with_learned(learned)
            .with_user_edits(&user_edits(self.tx, record, Some(until_ms))?);
        page.links = lookup_links(self.tx, owner, &lens)?;
        let mut missing = world;
        page.anchors.retain(|anchor| {
            anchor.role != AnchorRole::Mention
                || anchor
                    .node_id
                    .as_ref()
                    .is_some_and(|node| missing.remove(node))
        });
        for node in missing {
            page.anchors.push(AnchorView {
                role: AnchorRole::Mention,
                node_id: Some(node),
                name: String::new(),
            });
        }
        Ok(())
    }

    /// Each Lens section a replay to `until_ms` follows: page, title, key, when
    /// it was filed, and the claims and spans its basis cites, as it stood then.
    pub(crate) fn lens_sections_for_replay(
        &self,
        loupist_id: &str,
        until_ms: i64,
    ) -> KnowledgeResult<Vec<super::world_changes::ReplaySection>> {
        let mut out = Vec::new();
        for entry in index_entries(self.tx, loupist_id)? {
            if entry.kind == LensKind::Principle || entry.created_at_ms > until_ms {
                continue;
            }
            let body = match self.read_lens_page_as_of(loupist_id, &entry.record_id, until_ms, None)
            {
                Ok(page) => page.body.to_body(),
                Err(KnowledgeError::Invalid("memory_revision_expired")) => continue,
                Err(error) => return Err(error),
            };
            let Some(page) = body.page() else {
                continue;
            };
            for section in &page.sections {
                let filed: Option<i64> = self.tx.query_row(
                    "SELECT MIN(created_at_ms) FROM knowledge_lens_log
                     WHERE record_id = ?1 AND section_key = ?2",
                    params![entry.record_id, section.key.as_str()],
                    |row| row.get(0),
                )?;
                let mut claims = Vec::new();
                let mut spans = Vec::new();
                for reference in &section.basis.refs {
                    match reference {
                        BasisRef::Claim { claim_id } => claims.push(claim_id.clone()),
                        BasisRef::Span {
                            record_id, span_id, ..
                        } => spans.push((
                            span_id.clone(),
                            span_publication(self.tx, loupist_id, record_id, span_id)?,
                        )),
                        _ => {}
                    }
                }
                out.push(super::world_changes::ReplaySection {
                    record_id: entry.record_id.clone(),
                    title: entry.title.clone(),
                    key: section.key.as_str().to_owned(),
                    filed_at_ms: filed.unwrap_or(entry.created_at_ms),
                    claims,
                    spans,
                });
            }
        }
        Ok(out)
    }
}

/// Rolls a page body back to `until_ms`; see `read_lens_page_as_of`.
fn page_as_of(
    tx: &Transaction<'_>,
    record_id: &str,
    body: &mut LensBody,
    until_ms: i64,
    log_end: Option<i64>,
) -> KnowledgeResult<()> {
    let Some(page) = body.page_mut() else {
        return Ok(());
    };
    let mut statement = tx.prepare(
        "SELECT op_json ->> '$.op', section_key, before_json FROM knowledge_lens_log
         WHERE record_id = ?1 AND created_at_ms > ?2 AND rowid<=COALESCE(?3,9223372036854775807) ORDER BY created_at_ms, rowid",
    )?;
    let rows = statement
        .query_map(params![record_id, until_ms, log_end], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut rolled = BTreeSet::new();
    let mut summary = false;
    for (op, key, before) in rows {
        match (op.as_deref(), key) {
            (Some("summary"), _) if !summary => {
                summary = true;
                if let Some(text) = before
                    .as_deref()
                    .map(from_json::<Value>)
                    .transpose()?
                    .and_then(|value| value["summary"].as_str().map(str::to_owned))
                {
                    page.summary = text;
                }
            }
            (Some("put" | "retire"), Some(key)) if rolled.insert(key.clone()) => {
                let earlier = before
                    .as_deref()
                    .map(from_json::<super::lens_page::PageSection>)
                    .transpose()?;
                let position = page
                    .sections
                    .iter()
                    .position(|section| section.key.as_str() == key);
                match (earlier, position) {
                    (Some(earlier), Some(at)) => page.sections[at] = earlier,
                    (Some(earlier), None) => page.sections.push(earlier),
                    (None, Some(at)) => {
                        page.sections.remove(at);
                    }
                    (None, None) => {}
                }
            }
            _ => {}
        }
    }
    for section in &mut page.sections {
        let since = match &section.state {
            SectionState::Current => None,
            SectionState::Contested { since_ms, .. }
            | SectionState::Superseded { since_ms, .. } => Some(*since_ms),
        };
        if since.is_some_and(|since| since > until_ms) {
            section.state = state_from_events(tx, record_id, section.key.as_str(), until_ms, None)?;
        } else if let SectionState::Contested { since_ms, .. } = &section.state {
            // A second contested claim keeps the original since_ms. Use the
            // dated events for this interval so the later claim does not
            // appear on an earlier page. Retain an imported section whose
            // initial state has no local event.
            let dated = state_from_events(
                tx,
                record_id,
                section.key.as_str(),
                until_ms,
                Some((*since_ms, SectionState::Current)),
            )?;
            if matches!(&dated, SectionState::Contested { since_ms: first, .. } if first == since_ms)
            {
                section.state = dated;
            }
        }
    }
    Ok(())
}

/// A section's state from the dated Lens events up to `until_ms`, starting
/// from `filed` (when and in what state the section was filed) when given.
pub(super) fn state_from_events(
    tx: &Transaction<'_>,
    record_id: &str,
    key: &str,
    until_ms: i64,
    filed: Option<(i64, SectionState)>,
) -> KnowledgeResult<SectionState> {
    let mut statement = tx.prepare(
        "SELECT at_ms, kind, subject_id, after_summary, origin FROM knowledge_growth_events
         WHERE record_id = ?1 AND kind IN ('lens_superseded', 'lens_contested') AND at_ms <= ?2
         ORDER BY at_ms, event_id",
    )?;
    let rows = statement
        .query_map(params![record_id, until_ms], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let (since, mut state) = filed.unwrap_or((i64::MIN, SectionState::Current));
    for (at_ms, kind, subject, after, origin) in rows {
        if at_ms < since {
            continue;
        }
        let origin = origin
            .as_deref()
            .and_then(|raw| from_json::<Value>(raw).ok());
        let named = origin
            .as_ref()
            .and_then(|value| value.get("sections"))
            .and_then(Value::as_object)
            .filter(|sections| !sections.is_empty())
            .map(|sections| sections.contains_key(key))
            .unwrap_or_else(|| {
                subject
                    .as_deref()
                    .map(str::trim)
                    .filter(|subject| !subject.is_empty())
                    .map_or_else(
                        || {
                            after
                                .as_deref()
                                .unwrap_or("")
                                .split(',')
                                .any(|part| part.trim() == key)
                        },
                        |subject| subject == key,
                    )
            });
        if !named {
            continue;
        }
        let claim_ids = origin
            .as_ref()
            .and_then(|value| {
                value
                    .pointer(&format!("/sections/{key}"))
                    .or_else(|| value.get("claimIds"))
            })
            .and_then(|value| serde_json::from_value::<Vec<String>>(value.clone()).ok())
            .unwrap_or_default();
        state = super::world_changes::apply_section_transition(
            state,
            kind == "lens_contested",
            at_ms,
            claim_ids,
        );
    }
    Ok(state)
}

fn read_page_with_state(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    project_current: bool,
) -> KnowledgeResult<(PageRead, Vec<i64>)> {
    let mut loaded = load(tx, loupist_id, record_id)?;
    let Some(revision) = loaded.revision else {
        return Err(KnowledgeError::NotFound);
    };
    let (archived, learned, updated_at_ms): (bool, bool, i64) = tx.query_row(
        "SELECT archived_at_ms IS NOT NULL, learned, updated_at_ms FROM knowledge_lens_metadata WHERE record_id = ?1",
        [record_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let created_at_ms: i64 = tx.query_row(
        "SELECT created_at_ms FROM knowledge_records WHERE record_id = ?1",
        [record_id],
        |row| row.get(0),
    )?;
    let paused = super::memory_controls::load(tx, loupist_id)?
        .paused
        .contains(record_id);
    if project_current
        && !archived
        && loaded.body.page().is_some_and(|page| {
            page.sections.iter().any(|section| {
                section
                    .basis
                    .refs
                    .iter()
                    .any(|reference| matches!(reference, BasisRef::Claim { .. }))
            })
        })
    {
        let world = cited_claims(tx, loupist_id, &loaded.body)?;
        let now = crate::local_time::now().timestamp_millis();
        reconcile_superseded(tx, loupist_id, &mut loaded.body, &world, now, None)?;
    }
    let (lens_links, _) = links(&loaded.body);
    let (anchors, times) = anchors_of(tx, loupist_id, record_id)?;
    Ok((
        PageRead {
            record_id: record_id.to_owned(),
            revision_id: revision.revision_id,
            revision_digest: revision.revision_digest,
            kind: loaded.kind,
            title: loaded.record.title,
            archived,
            paused,
            learned,
            created_at_ms,
            updated_at_ms,
            body: LensBodyView::of(&loaded.body)
                .with_learned(super::learned_marks::learned_marks(
                    tx, loupist_id, record_id,
                )?)
                .with_user_edits(&user_edits(tx, record_id, None)?),
            suggested_sections: super::lens_page::suggested_sections(loaded.kind)
                .iter()
                .map(|key| (*key).to_owned())
                .collect(),
            anchors,
            links: lookup_links(tx, loupist_id, &lens_links)?,
            backlinks: backlinks_of(tx, loupist_id, record_id)?,
            history: history(tx, record_id, HISTORY_LIMIT)?,
        },
        times,
    ))
}

fn filter_anchor_times(page: &mut PageRead, times: Vec<i64>, until: i64) -> KnowledgeResult<()> {
    if times.len() != page.anchors.len() {
        return Err(super::call_read::EXPIRED);
    }
    page.anchors = std::mem::take(&mut page.anchors)
        .into_iter()
        .zip(times)
        .filter_map(|(a, time)| (a.role == AnchorRole::Mention || time <= until).then_some(a))
        .collect();
    Ok(())
}

fn anchors_of(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<(Vec<AnchorView>, Vec<i64>)> {
    let mut statement = tx.prepare(
        "SELECT role, node_id, name_fold, MIN(created_at_ms) FROM knowledge_lens_anchors
         WHERE loupist_id = ?1 AND record_id = ?2
         GROUP BY role, node_id, name_fold ORDER BY role, node_id, name_fold",
    )?;
    let rows = statement
        .query_map(params![loupist_id, record_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let mut labels: Option<BTreeMap<String, String>> = None;
    let mut anchors = Vec::new();
    let mut times = Vec::with_capacity(rows.len());
    for (role, node_id, name_fold, created) in rows {
        times.push(created);
        let role = match role.as_str() {
            "subject" => AnchorRole::Subject,
            "mention" => AnchorRole::Mention,
            _ => AnchorRole::Applied,
        };
        let name = if !name_fold.is_empty() {
            name_fold
        } else if let Some(node_id) = &node_id {
            if labels.is_none() {
                labels = Some(world_index(tx, loupist_id)?.labels);
            }
            labels
                .as_ref()
                .and_then(|labels| labels.get(node_id).cloned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        anchors.push(AnchorView {
            role,
            node_id,
            name,
        });
    }
    Ok((anchors, times))
}

fn lookup_links(
    tx: &Transaction<'_>,
    loupist_id: &str,
    ids: &BTreeSet<String>,
) -> KnowledgeResult<Vec<LensLinkView>> {
    let mut found = Vec::new();
    for record_id in ids.iter().take(LINK_LIMIT) {
        let link = tx
            .query_row(
                "SELECT title, kind FROM knowledge_lens_metadata WHERE loupist_id = ?1 AND record_id = ?2",
                params![loupist_id, record_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        if let Some((title, kind)) = link {
            if let Some(kind) = LensKind::parse(&kind) {
                found.push(LensLinkView {
                    record_id: record_id.clone(),
                    title,
                    kind,
                });
            }
        }
    }
    found.sort_by(|a, b| a.title.cmp(&b.title).then(a.record_id.cmp(&b.record_id)));
    Ok(found)
}

fn backlinks_of(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<Vec<LensLinkView>> {
    let mut statement = tx.prepare(
        "SELECT link.source_record_id, meta.title, meta.kind
         FROM knowledge_lens_links link
         JOIN knowledge_lens_metadata meta
           ON meta.record_id = link.source_record_id AND meta.loupist_id = link.loupist_id
         WHERE link.loupist_id = ?1 AND link.target_record_id = ?2 AND meta.archived_at_ms IS NULL
         ORDER BY meta.title, link.source_record_id LIMIT ?3",
    )?;
    let rows = statement.query_map(params![loupist_id, record_id, LINK_LIMIT as i64], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut links = Vec::new();
    for row in rows {
        let (record_id, title, kind) = row?;
        if let Some(kind) = LensKind::parse(&kind) {
            links.push(LensLinkView {
                record_id,
                title,
                kind,
            });
        }
    }
    Ok(links)
}

pub(super) fn history(
    tx: &Transaction<'_>,
    record_id: &str,
    limit: usize,
) -> KnowledgeResult<Vec<LensLogEntry>> {
    history_until(tx, record_id, limit, i64::MAX)
}

fn history_until(
    tx: &Transaction<'_>,
    record_id: &str,
    limit: usize,
    end: i64,
) -> KnowledgeResult<Vec<LensLogEntry>> {
    let mut statement = tx.prepare(
        "SELECT op_id, op_json ->> '$.op', outcome, section_key, origin, chat_id, message_id, created_at_ms, undoes_op_id,
                COALESCE(NULLIF(op_json ->> '$.heading', ''), before_json ->> '$.heading')
         FROM knowledge_lens_log WHERE record_id = ?1 AND rowid<=?3 AND outcome <> 'erased'
         ORDER BY created_at_ms DESC, rowid DESC LIMIT ?2",
    )?;
    let rows = statement.query_map(params![record_id, limit as i64, end], |row| {
        let key: Option<String> = row.get(3)?;
        let recorded: Option<String> = row.get(9)?;
        let section_heading = key.as_deref().map(|key| {
            recorded
                .filter(|heading| !heading.trim().is_empty())
                .unwrap_or_else(|| {
                    // Section keys are ASCII slugs. This also gives the renderer
                    // its canonical English spelling for a localized default.
                    let mut label = key.replace('-', " ");
                    if let Some(initial) = label.get_mut(..1) {
                        initial.make_ascii_uppercase();
                    }
                    label
                })
        });
        Ok(LensLogEntry {
            op_id: row.get(0)?,
            op: row.get(1)?,
            outcome: row.get(2)?,
            key,
            section_heading,
            origin: row.get(4)?,
            chat_id: row.get(5)?,
            message_id: row.get(6)?,
            created_at_ms: row.get(7)?,
            undoes_op_id: row.get(8)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Sections whose newest op, up to `until_ms` when given, is the user's own
/// put, with its time. The user's undo, forget or retire is not an edit, so
/// undoing an edit clears it.
pub(super) fn user_edits(
    connection: &Connection,
    record_id: &str,
    until_ms: Option<i64>,
) -> KnowledgeResult<BTreeMap<String, i64>> {
    let mut statement = connection.prepare(
        "WITH newest AS (
             SELECT section_key, origin, op_json ->> '$.op' AS op, created_at_ms,
                    ROW_NUMBER() OVER (PARTITION BY section_key ORDER BY rowid DESC) AS position
             FROM knowledge_lens_log
             WHERE record_id = ?1 AND section_key IS NOT NULL
               AND outcome IN ('added', 'replaced', 'retired')
               AND (?2 IS NULL OR created_at_ms <= ?2)
               AND undoes_op_id IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM knowledge_lens_log AS inverse
                 WHERE inverse.undoes_op_id = knowledge_lens_log.op_id
                   AND inverse.outcome IN ('added', 'replaced', 'retired')
                   AND (?2 IS NULL OR inverse.created_at_ms <= ?2)
               )
         )
         SELECT section_key, created_at_ms FROM newest
         WHERE position = 1 AND origin = 'user' AND op = 'put'",
    )?;
    let rows = statement.query_map(params![record_id, until_ms], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Writes the user's text over one section through the one page writer, as a
/// user put: the section becomes the user's, keeps its heading, role, date and
/// uncertainty, and the state rule runs on the references it keeps.
pub(super) fn edit_section(
    tx: &Transaction<'_>,
    loupist_id: &str,
    edit: &SectionEdit,
    at_ms: i64,
) -> KnowledgeResult<()> {
    validate_loupist_id(loupist_id)?;
    let target = PageTarget::Existing {
        record_id: edit.record_id.clone(),
    };
    if inactive_target(tx, loupist_id, &target)?.is_some() {
        return Err(KnowledgeError::Invalid(
            "restore this page before editing it",
        ));
    }
    let loaded = load(tx, loupist_id, &edit.record_id)?;
    require_edit(&loaded.record, loupist_id)?;
    let head = loaded.record.head_revision_id.clone();
    if head.as_deref() != Some(edit.revision.as_str()) {
        return Err(KnowledgeError::RevisionConflict {
            expected: Some(edit.revision.clone()),
            actual: head,
        });
    }
    let key = SectionKey::new(&edit.section_key)?;
    let section = loaded
        .body
        .page()
        .and_then(|page| page.section(&key))
        .ok_or(KnowledgeError::NotFound)?;
    let refs = match &edit.refs {
        None => section.basis.refs.clone(),
        Some(kept) => {
            if kept.iter().any(|kept| !section.basis.refs.contains(kept)) {
                return Err(KnowledgeError::Invalid(
                    "a section keeps only references it already cites",
                ));
            }
            section
                .basis
                .refs
                .iter()
                .filter(|cited| kept.contains(cited))
                .cloned()
                .collect()
        }
    };
    let op = LensOp::Put {
        key: key.clone(),
        heading: section.heading.clone(),
        markdown: edit.markdown.clone(),
        basis: Basis {
            refs,
            uncertainty: section.basis.uncertainty.clone(),
        },
        expected: Some(section_digest(section)),
    };
    let filing = BTreeMap::from([(
        0,
        SectionFiling {
            role: section.role,
            as_of: section.as_of.clone(),
            restored_origin: None,
        },
    )]);
    let filed = file_impl(
        tx,
        loupist_id,
        &FilingOrigin::User {
            chat_id: None,
            message_id: None,
        },
        vec![PageDelta {
            target,
            ops: vec![op],
        }],
        at_ms,
        FilingWrite {
            expected: None,
            undoes_op_id: None,
            sections: Some(&[filing]),
            admit: true,
        },
    )?;
    match filed
        .first()
        .and_then(|page| page.outcomes.first())
        .map(|op| &op.outcome)
    {
        Some(OpOutcome::Replaced { .. } | OpOutcome::AlreadyKnown { .. }) => Ok(()),
        Some(OpOutcome::RefusedBasis { .. }) => Err(KnowledgeError::Invalid(
            "this section needs at least one reference",
        )),
        Some(OpOutcome::RefusedText) => Err(KnowledgeError::LensBodyForbidden),
        Some(OpOutcome::SkippedStale { .. }) => Err(KnowledgeError::RevisionConflict {
            expected: Some(edit.revision.clone()),
            actual: None,
        }),
        _ => Err(KnowledgeError::Invalid("this section cannot be edited")),
    }
}

impl super::KnowledgeWrite<'_> {
    /// The user's edit of one section; see `edit_section`.
    pub fn edit_lens_section(
        &self,
        loupist_id: &str,
        edit: &SectionEdit,
        at_ms: i64,
    ) -> KnowledgeResult<()> {
        edit_section(self.tx, loupist_id, edit, at_ms)
    }

    /// Keys of the sections of a page whose newest op is the user's own edit.
    pub fn lens_user_edited_sections(
        &self,
        loupist_id: &str,
        record_id: &str,
    ) -> KnowledgeResult<BTreeSet<String>> {
        validate_loupist_id(loupist_id)?;
        lens_kind(self.tx, loupist_id, record_id)?;
        Ok(user_edits(self.tx, record_id, None)?.into_keys().collect())
    }
}

struct LogRow {
    record_id: String,
    op: LensOp,
    outcome: String,
    section_key: Option<String>,
    after_digest: Option<String>,
    before_json: Option<String>,
}

fn log_row(tx: &Transaction<'_>, loupist_id: &str, op_id: &str) -> KnowledgeResult<LogRow> {
    validate_knowledge_id(op_id, "lop")?;
    let row = tx
        .query_row(
            "SELECT record_id, op_json, outcome, section_key, after_digest, before_json
             FROM knowledge_lens_log WHERE op_id = ?1 AND loupist_id = ?2",
            params![op_id, loupist_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()?
        .ok_or(KnowledgeError::NotFound)?;
    Ok(LogRow {
        record_id: row.0,
        op: from_json(&row.1)?,
        outcome: row.2,
        section_key: row.3,
        after_digest: row.4,
        before_json: row.5,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct MessageUndo {
    /// Sections this message filed that were restored.
    pub undone: u32,
    /// Sections this message filed that a later edit kept.
    pub kept: u32,
}

/// A later filing of the same section, summary or status. A later op that a
/// later inverse undid, and that inverse, cancel out and do not count, so
/// undoing the newer run first leaves the older one restorable. Rows that undo
/// an op in `ignored`, and those ops themselves, are the message undo walking
/// backward and do not count either.
fn touched_after(
    tx: &Transaction<'_>,
    record_id: &str,
    op_id: &str,
    section_key: Option<&str>,
    op_name: &str,
    ignored: &BTreeSet<String>,
) -> KnowledgeResult<bool> {
    let mut statement = tx.prepare(
        "SELECT op_id, undoes_op_id FROM knowledge_lens_log
         WHERE record_id = ?1 AND op_id <> ?2
           AND rowid > (SELECT rowid FROM knowledge_lens_log WHERE op_id = ?2)
           AND COALESCE(section_key, '') = COALESCE(?3, '')
           AND outcome IN ('added', 'replaced', 'retired', 'summarized', 'status_set')
           AND (?3 IS NOT NULL OR json_extract(op_json, '$.op') = ?4)
           AND NOT EXISTS (
             SELECT 1 FROM knowledge_lens_log AS inverse
             WHERE inverse.undoes_op_id = knowledge_lens_log.op_id
               AND inverse.outcome IN ('added', 'replaced', 'retired', 'summarized', 'status_set')
           )
           AND NOT (undoes_op_id IS NOT NULL AND undoes_op_id IN (
             SELECT later.op_id FROM knowledge_lens_log AS later
             WHERE later.rowid > (SELECT rowid FROM knowledge_lens_log WHERE op_id = ?2)
           ))",
    )?;
    let rows = statement.query_map(params![record_id, op_id, section_key, op_name], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    for row in rows {
        let (id, undoes) = row?;
        if ignored.contains(&id)
            || undoes
                .as_ref()
                .is_some_and(|target| ignored.contains(target))
        {
            continue;
        }
        return Ok(true);
    }
    Ok(false)
}

/// Appends the inverse of one logged op. Refuses when a later op changed the
/// same section (or the summary or status), or when the op was undone already.
pub(super) fn undo_op(
    tx: &Transaction<'_>,
    loupist_id: &str,
    op_id: &str,
    at_ms: i64,
) -> KnowledgeResult<PageRead> {
    let record_id = undo_one(tx, loupist_id, op_id, at_ms, &BTreeSet::new())?;
    read_page(tx, loupist_id, &record_id)
}

fn undo_one(
    tx: &Transaction<'_>,
    loupist_id: &str,
    op_id: &str,
    at_ms: i64,
    ignored: &BTreeSet<String>,
) -> KnowledgeResult<String> {
    let row = log_row(tx, loupist_id, op_id)?;
    let undone: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM knowledge_lens_log WHERE undoes_op_id = ?1)",
        [op_id],
        |row| row.get(0),
    )?;
    if undone {
        return Err(KnowledgeError::Invalid("this change was undone already"));
    }
    if touched_after(
        tx,
        &row.record_id,
        op_id,
        row.section_key.as_deref(),
        row.op.name(),
        ignored,
    )? {
        return Err(KnowledgeError::Invalid(
            "a later change touched this section; undo it first",
        ));
    }
    let before: Option<Value> = row.before_json.as_deref().map(from_json).transpose()?;
    let mut sections = BTreeMap::new();
    let mut restore_section = |before: &Option<Value>, expected: Option<String>| {
        let section: PageSection = serde_json::from_value(
            before
                .clone()
                .ok_or(KnowledgeError::Invalid("nothing to restore"))?,
        )?;
        sections.insert(
            0,
            SectionFiling {
                role: section.role,
                as_of: section.as_of,
                restored_origin: Some(section.origin),
            },
        );
        Ok::<_, KnowledgeError>(LensOp::Put {
            key: section.key,
            heading: section.heading,
            markdown: section.markdown,
            basis: section.basis,
            expected,
        })
    };
    let inverse = match (&row.op, row.outcome.as_str()) {
        (LensOp::Put { key, .. }, "added") => LensOp::Retire {
            key: key.clone(),
            expected: row.after_digest.clone().unwrap_or_default(),
            why: "Undone by you".into(),
        },
        (LensOp::Put { .. }, "replaced") => restore_section(&before, row.after_digest.clone())?,
        (LensOp::Retire { .. }, "retired") => restore_section(&before, None)?,
        (LensOp::Summary { .. }, "summarized") => LensOp::Summary {
            text: before
                .as_ref()
                .and_then(|value| value["summary"].as_str())
                .unwrap_or_default()
                .to_owned(),
        },
        (LensOp::IdeaStatus { .. }, "status_set") => LensOp::IdeaStatus {
            status: before
                .as_ref()
                .map(|value| serde_json::from_value::<IdeaStatus>(value["status"].clone()))
                .transpose()?
                .unwrap_or(IdeaStatus::Open),
            why: "Undone by you".into(),
        },
        _ => {
            return Err(KnowledgeError::Invalid(
                "this entry changed nothing to undo",
            ))
        }
    };
    let record_id = row.record_id.clone();
    let filed = file_impl(
        tx,
        loupist_id,
        &FilingOrigin::User {
            chat_id: None,
            message_id: None,
        },
        vec![PageDelta {
            target: PageTarget::Existing {
                record_id: record_id.clone(),
            },
            ops: vec![inverse],
        }],
        at_ms,
        FilingWrite {
            expected: None,
            undoes_op_id: Some(op_id),
            sections: Some(&[sections]),
            admit: true,
        },
    )?;
    if !filed.iter().any(|page| page.changed) {
        return Err(KnowledgeError::Invalid(
            "the page no longer holds what this change wrote",
        ));
    }
    Ok(record_id)
}

struct FiledByMessage {
    op_id: String,
    record_id: String,
    section_key: Option<String>,
    op_name: String,
}

/// Restores the sections one message filed. A section edited since that filing
/// stays as it is. The decision is one transaction: either every restoration
/// lands, or none do. A second call changes nothing.
pub(super) fn undo_message(
    tx: &Transaction<'_>,
    loupist_id: &str,
    message_id: &str,
    at_ms: i64,
) -> KnowledgeResult<MessageUndo> {
    validate_loupist_id(loupist_id)?;
    super::model::validate_text(message_id, 256, false, "message is invalid")?;
    validate_time(at_ms)?;
    let mut statement = tx.prepare(
        "SELECT op_id, record_id, section_key, json_extract(op_json, '$.op')
         FROM knowledge_lens_log
         WHERE loupist_id = ?1 AND message_id = ?2
           AND outcome IN ('added', 'replaced', 'retired', 'summarized', 'status_set')
           AND undoes_op_id IS NULL
         ORDER BY rowid",
    )?;
    let filed = statement
        .query_map(params![loupist_id, message_id], |row| {
            Ok(FiledByMessage {
                op_id: row.get(0)?,
                record_id: row.get(1)?,
                section_key: row.get(2)?,
                op_name: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    if let Some(recorded) = recorded_message_undo(tx, loupist_id, message_id)? {
        return Ok(recorded);
    }
    if filed.is_empty() {
        return Ok(MessageUndo { undone: 0, kept: 0 });
    }
    let groups = group_message_filings(filed);
    let ignored = groups
        .iter()
        .flat_map(|group| group.iter().map(|op| op.op_id.clone()))
        .collect::<BTreeSet<_>>();
    let mut undone = 0;
    let mut kept = 0;
    let mut restore = Vec::new();
    for group in &groups {
        let last = group.last().expect("group");
        if touched_after(
            tx,
            &last.record_id,
            &last.op_id,
            last.section_key.as_deref(),
            &last.op_name,
            &BTreeSet::new(),
        )? {
            kept += 1;
        } else {
            undone += 1;
            restore.extend(group.iter().rev().map(|op| op.op_id.clone()));
        }
    }
    for op_id in &restore {
        undo_one(tx, loupist_id, op_id, at_ms, &ignored)?;
    }
    note_message_undo(
        tx,
        loupist_id,
        &groups[0][0],
        message_id,
        undone,
        kept,
        at_ms,
    )?;
    Ok(MessageUndo { undone, kept })
}

/// The counts stored with a message undo, for a later call and for a loaded run.
///
/// A marker written before counts were stored has no `message_id`. It is still
/// this message's undo when `undoes_op_id` names one of the message's ops, and
/// the counts are the sections that undo restored and the ones it left.
pub(crate) fn recorded_message_undo(
    connection: &Connection,
    loupist_id: &str,
    message_id: &str,
) -> Result<Option<MessageUndo>, rusqlite::Error> {
    let stored: Option<String> = connection
        .query_row(
            "SELECT op_json FROM knowledge_lens_log
             WHERE loupist_id = ?1 AND message_id = ?2 AND outcome = 'message_undo'
             ORDER BY created_at_ms DESC, rowid DESC LIMIT 1",
            params![loupist_id, message_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(counts) = stored.as_deref().and_then(message_undo_counts) {
        return Ok(Some(counts));
    }
    let marker: Option<(i64, i64)> = connection
        .query_row(
            "SELECT marker.rowid, marker.created_at_ms FROM knowledge_lens_log AS marker
             WHERE marker.loupist_id = ?1 AND marker.outcome = 'message_undo'
               AND (
                 marker.message_id = ?2
                 OR marker.undoes_op_id IN (
                   SELECT filed.op_id FROM knowledge_lens_log AS filed
                   WHERE filed.loupist_id = ?1 AND filed.message_id = ?2
                     AND filed.outcome IN ('added', 'replaced', 'retired', 'summarized', 'status_set')
                     AND filed.undoes_op_id IS NULL
                 )
               )
             ORDER BY marker.created_at_ms DESC, marker.rowid DESC LIMIT 1",
            params![loupist_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((marker, at_ms)) = marker else {
        return Ok(None);
    };
    Ok(Some(counts_before_marker(
        connection, loupist_id, message_id, marker, at_ms,
    )?))
}

/// Sections this message undo restored, and sections it left.
///
/// The restorations are the inverses written with the marker. An earlier undo
/// of one section is why that section was kept, and a later undo is not this
/// decision.
fn counts_before_marker(
    connection: &Connection,
    loupist_id: &str,
    message_id: &str,
    marker_rowid: i64,
    marker_at_ms: i64,
) -> Result<MessageUndo, rusqlite::Error> {
    let mut filed_statement = connection.prepare(
        "SELECT op_id, record_id, section_key, json_extract(op_json, '$.op')
         FROM knowledge_lens_log
         WHERE loupist_id = ?1 AND message_id = ?2
           AND outcome IN ('added', 'replaced', 'retired', 'summarized', 'status_set')
           AND undoes_op_id IS NULL
         ORDER BY rowid",
    )?;
    let filed = filed_statement
        .query_map(params![loupist_id, message_id], |row| {
            Ok(FiledByMessage {
                op_id: row.get(0)?,
                record_id: row.get(1)?,
                section_key: row.get(2)?,
                op_name: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(filed_statement);
    let mut inverted_statement = connection.prepare(
        "SELECT undoes_op_id FROM knowledge_lens_log
         WHERE loupist_id = ?1 AND rowid < ?2 AND created_at_ms = ?3
           AND undoes_op_id IS NOT NULL
           AND outcome IN ('added', 'replaced', 'retired', 'summarized', 'status_set')",
    )?;
    let inverted = inverted_statement
        .query_map(params![loupist_id, marker_rowid, marker_at_ms], |row| {
            row.get(0)
        })?
        .collect::<Result<BTreeSet<String>, _>>()?;
    drop(inverted_statement);
    let mut undone = 0;
    let mut kept = 0;
    for group in group_message_filings(filed) {
        if group.iter().any(|op| inverted.contains(&op.op_id)) {
            undone += 1;
        } else {
            kept += 1;
        }
    }
    Ok(MessageUndo { undone, kept })
}

fn group_message_filings(filed: Vec<FiledByMessage>) -> Vec<Vec<FiledByMessage>> {
    let mut groups: Vec<Vec<FiledByMessage>> = Vec::new();
    for op in filed {
        let same = groups.iter_mut().find(|group| {
            let first = &group[0];
            first.record_id == op.record_id
                && first.section_key == op.section_key
                && (first.section_key.is_some() || first.op_name == op.op_name)
        });
        if let Some(group) = same {
            group.push(op);
        } else {
            groups.push(vec![op]);
        }
    }
    groups
}

fn message_undo_counts(json: &str) -> Option<MessageUndo> {
    let value: Value = serde_json::from_str(json).ok()?;
    if value.get("op").and_then(Value::as_str) != Some("message_undo") {
        return None;
    }
    Some(MessageUndo {
        undone: value
            .get("undone")
            .and_then(Value::as_u64)?
            .try_into()
            .ok()?,
        kept: value.get("kept").and_then(Value::as_u64)?.try_into().ok()?,
    })
}

fn note_message_undo(
    tx: &Transaction<'_>,
    loupist_id: &str,
    sample: &FiledByMessage,
    message_id: &str,
    undone: u32,
    kept: u32,
    at_ms: i64,
) -> KnowledgeResult<()> {
    let op_json = serde_json::json!({
        "op": "message_undo",
        "undone": undone,
        "kept": kept,
    })
    .to_string();
    tx.execute(
        "INSERT INTO knowledge_lens_log
            (op_id, loupist_id, record_id, op_json, outcome, origin, message_id, created_at_ms, undoes_op_id)
         VALUES (?1, ?2, ?3, ?4, 'message_undo', 'user', ?5, ?6, ?7)",
        params![
            mint_id("lop"),
            loupist_id,
            sample.record_id,
            op_json,
            message_id,
            at_ms,
            sample.op_id,
        ],
    )?;
    Ok(())
}

/// The user retires a section. Only a user put may bring that key back.
pub(super) fn forget_section(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    key: &str,
    at_ms: i64,
) -> KnowledgeResult<PageRead> {
    let key = SectionKey::new(key)?;
    let loaded = load(tx, loupist_id, record_id)?;
    let section = loaded
        .body
        .page()
        .and_then(|page| page.section(&key))
        .ok_or(KnowledgeError::NotFound)?;
    file(
        tx,
        loupist_id,
        &FilingOrigin::User {
            chat_id: None,
            message_id: None,
        },
        vec![PageDelta {
            target: PageTarget::Existing {
                record_id: record_id.to_owned(),
            },
            ops: vec![LensOp::Retire {
                key,
                expected: section_digest(section),
                why: "Forgotten by you".into(),
            }],
        }],
        at_ms,
    )?;
    super::revision::revoke_reads(tx, loupist_id)?;
    read_page(tx, loupist_id, record_id)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LearnedOutcome {
    pub op_id: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LearnedPage {
    pub record_id: String,
    pub title: String,
    pub kind: LensKind,
    pub created: bool,
    pub outcomes: Vec<LearnedOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LearnedDigest {
    pub message_id: String,
    pub pages: Vec<LearnedPage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub scripts: Option<Vec<crate::store::scripts::ScriptRef>>,
}

/// What each message filed, derived from the log.
pub(super) fn learned_digest(
    tx: &Transaction<'_>,
    loupist_id: &str,
    message_ids: &[String],
) -> KnowledgeResult<Vec<LearnedDigest>> {
    let mut digests = Vec::with_capacity(message_ids.len());
    for message_id in message_ids {
        let mut statement = tx.prepare(
            "SELECT l.op_id, l.record_id, l.outcome, l.section_key, m.title, m.kind
             FROM knowledge_lens_log l JOIN knowledge_lens_metadata m ON m.record_id = l.record_id
             WHERE l.loupist_id = ?1 AND l.message_id = ?2
             ORDER BY l.created_at_ms, l.rowid",
        )?;
        let rows = statement
            .query_map(params![loupist_id, message_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        let mut pages: Vec<LearnedPage> = Vec::new();
        for (op_id, record_id, outcome, key, title, kind) in rows {
            let page = match pages.iter_mut().find(|page| page.record_id == record_id) {
                Some(page) => page,
                None => {
                    let created: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM knowledge_growth_events
                         WHERE loupist_id = ?1 AND record_id = ?2 AND kind = 'lens_created' AND origin_message_id = ?3)",
                        params![loupist_id, record_id, message_id],
                        |row| row.get(0),
                    )?;
                    pages.push(LearnedPage {
                        record_id: record_id.clone(),
                        title,
                        kind: LensKind::parse(&kind).unwrap_or(LensKind::Subject),
                        created,
                        outcomes: Vec::new(),
                    });
                    pages.last_mut().expect("pushed")
                }
            };
            page.outcomes.push(LearnedOutcome {
                op_id,
                outcome,
                key,
            });
        }
        let scripts = crate::store::scripts::learned_for_message(tx, loupist_id, message_id)?;
        digests.push(LearnedDigest {
            message_id: message_id.clone(),
            pages,
            scripts: (!scripts.is_empty()).then_some(scripts),
        });
    }
    Ok(digests)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub record_id: String,
    pub title: String,
    pub kind: LensKind,
    pub summary: String,
}

/// Active pages anchored to a World node, by any role.
pub(super) fn pages_for_node(
    tx: &Transaction<'_>,
    loupist_id: &str,
    node_id: &str,
) -> KnowledgeResult<Vec<PageSummary>> {
    let mut statement = tx.prepare(
        "SELECT DISTINCT m.record_id, m.title, m.kind FROM knowledge_lens_anchors a
         JOIN knowledge_lens_metadata m ON m.record_id = a.record_id
         WHERE a.loupist_id = ?1 AND a.node_id = ?2 AND m.archived_at_ms IS NULL
         ORDER BY m.updated_at_ms DESC, m.record_id",
    )?;
    let rows = statement
        .query_map(params![loupist_id, node_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let removed = super::memory_controls::load(tx, loupist_id)?.removed;
    let mut pages = Vec::new();
    for (record_id, title, kind) in rows {
        if removed.contains(&record_id) {
            continue;
        }
        let Some(kind) = LensKind::parse(&kind) else {
            continue;
        };
        let summary = load(tx, loupist_id, &record_id)?.body.summary();
        pages.push(PageSummary {
            record_id,
            title,
            kind,
            summary,
        });
    }
    Ok(pages)
}

/// [`pages_for_node`] as it stood at `until_ms` (the end of a cutoff day): a
/// page that existed then and was not archived by then, with membership and
/// summary from the same publication. A principle
/// applies as it is today. The caller decides that the node itself was known.
pub(super) fn pages_for_node_as_of(
    write: &super::KnowledgeWrite<'_>,
    loupist_id: &str,
    node_id: &str,
    until_ms: i64,
) -> KnowledgeResult<Vec<PageSummary>> {
    let tx = write.tx;
    let mut statement = tx.prepare(
        "SELECT m.record_id FROM knowledge_lens_metadata m JOIN knowledge_records r USING(record_id)
         WHERE m.loupist_id=?1 AND r.owner_loupist_id=?1 AND
           ((m.kind='principle' AND m.archived_at_ms IS NULL) OR
            (m.kind<>'principle' AND r.created_at_ms<=?2 AND (m.archived_at_ms IS NULL OR m.archived_at_ms>?2)))
           AND (EXISTS(SELECT 1 FROM knowledge_lens_anchors a WHERE a.loupist_id=?1
                      AND a.record_id=m.record_id AND a.node_id=?3)
                OR EXISTS(SELECT 1 FROM knowledge_revision_intervals i WHERE i.record_id=m.record_id AND
                   (i.first_generation=0 OR EXISTS(SELECT 1 FROM json_each(i.lens_projection,'$.anchors') a
                                               WHERE a.value->>'$.nodeId'=?3))))
         ORDER BY m.updated_at_ms DESC,m.record_id")?;
    let ids = statement
        .query_map(params![loupist_id, until_ms, node_id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    let removed = super::memory_controls::load(tx, loupist_id)?.removed;
    let mut pages = Vec::new();
    for id in ids {
        if removed.contains(&id) {
            continue;
        }
        let page = match write.read_lens_page_as_of(loupist_id, &id, until_ms, None) {
            Ok(page) => page,
            Err(KnowledgeError::Invalid("memory_revision_expired")) => continue,
            Err(error) => return Err(error),
        };
        if page
            .anchors
            .iter()
            .any(|a| a.node_id.as_deref() == Some(node_id))
        {
            pages.push(PageSummary {
                record_id: id,
                summary: page.body.summary().to_owned(),
                title: page.title,
                kind: page.kind,
            });
        }
    }
    Ok(pages)
}

/// One line of the Lens index: what a turn sees of a page before reading it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexEntry {
    pub record_id: String,
    pub kind: LensKind,
    pub title: String,
    pub summary: String,
    pub section_count: usize,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub node_ids: BTreeSet<String>,
    pub map_names: Vec<String>,
    pub learned: bool,
}

/// Every active, unpaused page of the Loupist with its anchors resolved to names.
pub(super) fn index_entries(
    tx: &Transaction<'_>,
    loupist_id: &str,
) -> KnowledgeResult<Vec<IndexEntry>> {
    validate_loupist_id(loupist_id)?;
    let controls = super::memory_controls::load(tx, loupist_id)?;
    let mut statement = tx.prepare(
        "SELECT m.record_id, m.kind, m.title, m.updated_at_ms, m.learned, r.created_at_ms
         FROM knowledge_lens_metadata m JOIN knowledge_records r ON r.record_id = m.record_id
         WHERE m.loupist_id = ?1 AND m.archived_at_ms IS NULL AND r.owner_loupist_id = ?1
         ORDER BY m.updated_at_ms DESC, m.record_id",
    )?;
    let rows = statement
        .query_map([loupist_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, bool>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    let mut anchors = tx.prepare(
        "SELECT node_id, name_fold FROM knowledge_lens_anchors
         WHERE loupist_id = ?1 AND record_id = ?2 AND role IN ('subject', 'mention')
         ORDER BY role, created_at_ms",
    )?;
    let labels = world_index(tx, loupist_id)?.labels;
    let mut entries = Vec::new();
    for (record_id, kind, title, updated_at_ms, learned, created_at_ms) in rows {
        if controls.paused.contains(&record_id) || controls.removed.contains(&record_id) {
            continue;
        }
        let Some(kind) = LensKind::parse(&kind) else {
            continue;
        };
        let loaded = load(tx, loupist_id, &record_id)?;
        let mut node_ids = BTreeSet::new();
        let mut map_names = Vec::new();
        for row in anchors.query_map(params![loupist_id, record_id], |row| {
            Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?))
        })? {
            let (node_id, name_fold) = row?;
            let name = node_id
                .as_ref()
                .and_then(|id| labels.get(id).cloned())
                .unwrap_or(name_fold);
            if let Some(node_id) = node_id {
                node_ids.insert(node_id);
            }
            if !name.is_empty() && !map_names.contains(&name) && map_names.len() < 3 {
                map_names.push(name);
            }
        }
        entries.push(IndexEntry {
            record_id,
            kind,
            title,
            summary: loaded.body.summary(),
            section_count: loaded.body.page().map_or(0, |page| page.sections.len()),
            created_at_ms,
            updated_at_ms,
            node_ids,
            map_names,
            learned,
        });
    }
    Ok(entries)
}

pub(super) fn set_lens_archived(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
    archived: bool,
    rationale: &str,
    at_ms: i64,
    actor: &str,
) -> KnowledgeResult<()> {
    super::model::validate_text(rationale, 16_000, false, "change rationale is invalid")?;
    let module = require_record(tx, loupist_id, record_id)?;
    if module.kind != RecordKind::Lens {
        return Err(KnowledgeError::Invalid("record is not a Lens"));
    }
    if archived == module.archived_at_ms.is_some() {
        return Ok(());
    }
    let kind = lens_kind(tx, loupist_id, record_id)?;
    if !archived {
        if kind == LensKind::Principle {
            let p = super::principles::principle_read(tx, loupist_id, record_id)?;
            super::principles::require_unique_statement(
                tx,
                loupist_id,
                &p.statement,
                Some(record_id),
            )?;
        } else if active_by_title(tx, loupist_id, kind, &module.title)?.is_some()
            || (kind == LensKind::Perspective && active_perspective(tx, loupist_id)?.is_some())
        {
            return Err(KnowledgeError::Invalid(
                "an active page already uses this title",
            ));
        }
    }
    tx.execute(
        "UPDATE knowledge_lens_metadata SET archived_at_ms = ?1, updated_at_ms = ?2 WHERE record_id = ?3 AND loupist_id = ?4",
        params![archived.then_some(at_ms), at_ms, record_id, loupist_id],
    )?;
    super::revision::invalidate_read_pins(tx, loupist_id)?;
    let mut event = super::growth::GrowthEvent::new(
        loupist_id,
        record_id,
        at_ms,
        if archived {
            "lens_archived"
        } else {
            "lens_restored"
        },
        actor,
        rationale,
    );
    event.before_summary = Some(super::growth::one_line(&format!(
        "{}: {}",
        module.title,
        if archived { "active" } else { "archived" }
    )));
    event.after_summary = Some(super::growth::one_line(&format!(
        "{}: {}",
        module.title,
        if archived { "archived" } else { "active" }
    )));
    if kind == LensKind::Principle {
        event.origin = Some("settings".into());
    }
    event.insert(tx)
}

pub(super) fn lens_listing(
    tx: &Transaction<'_>,
    loupist_id: &str,
    record_id: &str,
) -> KnowledgeResult<(i64, bool, bool)> {
    let (updated_at_ms, archived_at_ms, learned) = tx.query_row(
        "SELECT updated_at_ms, archived_at_ms, learned FROM knowledge_lens_metadata WHERE loupist_id = ?1 AND record_id = ?2",
        params![loupist_id, record_id],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?, row.get::<_, bool>(2)?)),
    )?;
    Ok((updated_at_ms, archived_at_ms.is_some(), learned))
}

#[cfg(test)]
#[path = "lens/section_edit_tests.rs"]
mod section_edit_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::lens_page::{BasisRef, PageKind};
    use crate::knowledge::{
        Authorship, ClaimEndpoint, Coverage, CreateRecord, GraphClaim, KnowledgeStore,
        RepresentationRole, RetainMaterial, RetainNewSource, SealWorld, Selector, SourceClass,
    };

    const LOUPIST: &str = "loupist-a";

    fn store() -> (tempfile::TempDir, KnowledgeStore) {
        let directory = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::open(directory.path().join("knowledge.sqlite")).unwrap();
        (directory, store)
    }

    fn turn(message: &str) -> FilingOrigin {
        FilingOrigin::Turn {
            chat_id: "chat-1".into(),
            message_id: message.into(),
            user_message_id: Some("user-1".into()),
            unattended: false,
        }
    }

    fn user() -> FilingOrigin {
        FilingOrigin::User {
            chat_id: None,
            message_id: None,
        }
    }

    fn claim() -> Basis {
        Basis {
            refs: vec![BasisRef::Claim {
                claim_id: "clm_1".into(),
            }],
            uncertainty: None,
        }
    }

    fn put(key: &str, markdown: &str, expected: Option<String>) -> LensOp {
        LensOp::Put {
            key: SectionKey::new(key).unwrap(),
            heading: key.to_uppercase(),
            markdown: markdown.into(),
            basis: claim(),
            expected,
        }
    }

    fn create_subject(title: &str, ops: Vec<LensOp>) -> PageDelta {
        PageDelta {
            target: PageTarget::Create {
                kind: PageKind::Subject,
                title: title.into(),
                anchors: vec![AnchorInput::Name { name: title.into() }],
            },
            ops,
        }
    }

    fn existing(record_id: &str, ops: Vec<LensOp>) -> PageDelta {
        PageDelta {
            target: PageTarget::Existing {
                record_id: record_id.into(),
            },
            ops,
        }
    }

    fn file_in(
        store: &KnowledgeStore,
        origin: &FilingOrigin,
        deltas: Vec<PageDelta>,
        at_ms: i64,
    ) -> Vec<FiledPage> {
        store
            .transact(|write| write.file(LOUPIST, origin, deltas, at_ms))
            .unwrap()
    }

    fn read(store: &KnowledgeStore, record_id: &str) -> PageRead {
        store
            .read(|write| write.read_page(LOUPIST, record_id))
            .unwrap()
    }

    fn digest(page: &PageRead, key: &str) -> String {
        page.body
            .sections()
            .iter()
            .find(|section| section.key.as_str() == key)
            .unwrap()
            .digest
            .clone()
    }

    fn log_rows(store: &KnowledgeStore, record_id: &str) -> Vec<(String, String)> {
        store
            .read(|write| {
                let mut statement = write.tx.prepare(
                    "SELECT outcome, origin FROM knowledge_lens_log WHERE record_id = ?1 ORDER BY created_at_ms, rowid",
                )?;
                let rows = statement
                    .query_map([record_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .unwrap()
    }

    fn revision_count(store: &KnowledgeStore, record_id: &str) -> i64 {
        store
            .read(|write| {
                Ok(write.tx.query_row(
                    "SELECT count(*) FROM knowledge_record_revisions WHERE record_id = ?1",
                    [record_id],
                    |row| row.get(0),
                )?)
            })
            .unwrap()
    }

    fn event_count(store: &KnowledgeStore, record_id: &str) -> i64 {
        store
            .read(|write| {
                Ok(write.tx.query_row(
                    "SELECT count(*) FROM knowledge_growth_events WHERE record_id = ?1",
                    [record_id],
                    |row| row.get(0),
                )?)
            })
            .unwrap()
    }

    #[test]
    fn filing_a_sourced_subject_page_reads_back_with_digests_and_log() {
        let (_dir, store) = store();
        let filed = file_in(
            &store,
            &turn("msg-1"),
            vec![create_subject(
                "NVIDIA",
                vec![
                    put("facts", "Data center revenue doubled.", None),
                    LensOp::Summary {
                        text: "GPU maker.".into(),
                    },
                ],
            )],
            100,
        );
        assert_eq!(filed.len(), 1);
        assert!(filed[0].created && filed[0].changed);
        assert_eq!(filed[0].kind, LensKind::Subject);
        assert!(matches!(
            filed[0].outcomes[0].outcome,
            OpOutcome::Added { .. }
        ));
        let page = read(&store, &filed[0].record_id);
        assert_eq!(page.kind, LensKind::Subject);
        assert_eq!(page.title, "NVIDIA");
        assert_eq!(page.body.summary(), "GPU maker.");
        let section = &page.body.sections()[0];
        assert_eq!(section.chip, BasisChip::Source);
        assert_eq!(section.origin, Origin::Loupist);
        assert_eq!(section.digest.len(), 64);
        assert_eq!(page.anchors[0].role, AnchorRole::Subject);
        assert_eq!(page.anchors[0].name, "nvidia");
        assert_eq!(page.history.len(), 2);
        assert_eq!(page.history[0].origin, "turn");
        assert_eq!(page.history[0].message_id.as_deref(), Some("msg-1"));
        assert!(page.learned);
        assert_eq!(revision_count(&store, &page.record_id), 1);
        assert_eq!(event_count(&store, &page.record_id), 1);
        let learned = store
            .read(|write| write.learned_digest(LOUPIST, &["msg-1".into()]))
            .unwrap();
        assert_eq!(learned[0].pages.len(), 1);
        assert!(learned[0].pages[0].created);
        assert_eq!(learned[0].pages[0].outcomes.len(), 2);
    }

    #[test]
    fn disjoint_edits_land_overlap_is_logged_stale_and_replay_is_a_no_op() {
        let (_dir, store) = store();
        let filed = file_in(
            &store,
            &turn("msg-1"),
            vec![create_subject(
                "NVIDIA",
                vec![put("facts", "A", None), put("risks", "B", None)],
            )],
            100,
        );
        let id = filed[0].record_id.clone();
        let page = read(&store, &id);
        let facts = digest(&page, "facts");
        let risks = digest(&page, "risks");
        let first = file_in(
            &store,
            &turn("msg-2"),
            vec![existing(&id, vec![put("facts", "A2", Some(facts.clone()))])],
            200,
        );
        let second = file_in(
            &store,
            &FilingOrigin::Learning {
                review_id: "rev-1".into(),
            },
            vec![existing(
                &id,
                vec![
                    put("risks", "B2", Some(risks)),
                    put("facts", "A3", Some(facts)),
                ],
            )],
            300,
        );
        assert!(matches!(
            first[0].outcomes[0].outcome,
            OpOutcome::Replaced { .. }
        ));
        assert!(matches!(
            second[0].outcomes[0].outcome,
            OpOutcome::Replaced { .. }
        ));
        assert!(matches!(
            second[0].outcomes[1].outcome,
            OpOutcome::SkippedStale { .. }
        ));
        let page = read(&store, &id);
        let text = |key: &str| {
            page.body
                .sections()
                .iter()
                .find(|s| s.key.as_str() == key)
                .unwrap()
                .markdown
                .clone()
        };
        assert_eq!(text("facts"), "A2");
        assert_eq!(text("risks"), "B2");
        let rows = log_rows(&store, &id);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[4], ("skipped_stale".into(), "learning".into()));
        let revisions = revision_count(&store, &id);
        let events = event_count(&store, &id);
        let replay = file_in(
            &store,
            &turn("msg-3"),
            vec![existing(
                &id,
                vec![put("facts", "A2", Some(digest(&page, "facts")))],
            )],
            400,
        );
        assert!(matches!(
            replay[0].outcomes[0].outcome,
            OpOutcome::AlreadyKnown { .. }
        ));
        assert!(!replay[0].changed);
        assert_eq!(revision_count(&store, &id), revisions);
        assert_eq!(event_count(&store, &id), events);
        assert_eq!(log_rows(&store, &id).len(), 6);
    }

    #[test]
    fn undo_restores_what_its_own_op_found_within_one_filing() {
        let (_dir, store) = store();
        let filed = file_in(
            &store,
            &user(),
            vec![create_subject(
                "Undo probe",
                vec![
                    put("facts", "Original fact.", None),
                    LensOp::Summary {
                        text: "Original summary.".into(),
                    },
                ],
            )],
            100,
        );
        let record_id = &filed[0].record_id;
        let revised = file_in(
            &store,
            &turn("msg-2"),
            vec![existing(
                record_id,
                vec![
                    LensOp::Summary {
                        text: "Intermediate summary.".into(),
                    },
                    LensOp::Summary {
                        text: "Final summary.".into(),
                    },
                ],
            )],
            200,
        );
        let undone = store
            .transact(|write| write.undo_op(LOUPIST, &revised[0].outcomes[1].op_id, 300))
            .unwrap();
        assert_eq!(undone.body.summary(), "Intermediate summary.");
        // A summary written over none is undone to none.
        let bare = file_in(
            &store,
            &user(),
            vec![create_subject("Bare", vec![put("facts", "A fact.", None)])],
            400,
        );
        let summarized = file_in(
            &store,
            &turn("msg-3"),
            vec![existing(
                &bare[0].record_id,
                vec![LensOp::Summary {
                    text: "A later summary.".into(),
                }],
            )],
            500,
        );
        let cleared = store
            .transact(|write| write.undo_op(LOUPIST, &summarized[0].outcomes[0].op_id, 600))
            .unwrap();
        assert_eq!(cleared.body.summary(), "");
    }

    #[test]
    fn a_create_landing_on_an_existing_page_only_adds_absent_sections() {
        let (_dir, store) = store();
        let idea = |title: &str, ops: Vec<LensOp>| PageDelta {
            target: PageTarget::Create {
                kind: PageKind::Idea,
                title: title.into(),
                anchors: vec![],
            },
            ops,
        };
        let first = file_in(
            &store,
            &turn("msg-1"),
            vec![idea(
                "Hanbit pricing power",
                vec![
                    put("claim", "Hanbit can raise LFP prices.", None),
                    LensOp::Summary {
                        text: "The user's idea: Hanbit can raise prices.".into(),
                    },
                ],
            )],
            100,
        );
        let id = first[0].record_id.clone();
        let claim_digest = digest(&read(&store, &id), "claim");
        let again = file_in(
            &store,
            &turn("msg-2"),
            vec![idea(
                "hanbit PRICING power",
                vec![
                    LensOp::IdeaStatus {
                        status: IdeaStatus::Refuted,
                        why: "No basis given.".into(),
                    },
                    LensOp::Summary {
                        text: "Refuted.".into(),
                    },
                    put(
                        "claim",
                        "Hanbit cannot raise prices.",
                        Some(claim_digest.clone()),
                    ),
                    LensOp::Retire {
                        key: SectionKey::new("claim").unwrap(),
                        expected: claim_digest,
                        why: "Wrong.".into(),
                    },
                    put("checks", "Watch LFP contract prices.", None),
                ],
            )],
            200,
        );
        assert_eq!(again[0].record_id, id);
        let claim = || Some(SectionKey::new("claim").unwrap());
        assert_eq!(
            again[0]
                .outcomes
                .iter()
                .map(|op| op.outcome.clone())
                .collect::<Vec<_>>(),
            vec![
                OpOutcome::SkippedStale { key: None },
                OpOutcome::SkippedStale { key: None },
                OpOutcome::SkippedStale { key: claim() },
                OpOutcome::SkippedStale { key: claim() },
                OpOutcome::Added {
                    key: SectionKey::new("checks").unwrap()
                },
            ]
        );
        let page = read(&store, &id);
        assert_eq!(
            page.body.summary(),
            "The user's idea: Hanbit can raise prices."
        );
        assert!(
            matches!(&page.body, LensBodyView::Idea { idea, .. } if idea.status == IdeaStatus::Open)
        );
        assert_eq!(
            page.body.sections()[0].markdown,
            "Hanbit can raise LFP prices."
        );
        assert_eq!(page.body.sections().len(), 2);
    }

    #[test]
    fn duplicate_title_create_merges_and_perspective_is_single() {
        let (_dir, store) = store();
        let first = file_in(
            &store,
            &turn("msg-1"),
            vec![create_subject("NVIDIA", vec![put("facts", "A", None)])],
            100,
        );
        let second = file_in(
            &store,
            &turn("msg-2"),
            vec![PageDelta {
                target: PageTarget::Create {
                    kind: PageKind::Subject,
                    title: "  nvidia ".into(),
                    anchors: vec![],
                },
                ops: vec![put("drivers", "B", None)],
            }],
            200,
        );
        assert_eq!(first[0].record_id, second[0].record_id);
        assert!(!second[0].created);
        assert_eq!(read(&store, &first[0].record_id).body.sections().len(), 2);
        let perspective = |title: &str, at| {
            file_in(
                &store,
                &turn("msg-p"),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Perspective,
                        title: title.into(),
                        anchors: vec![],
                    },
                    ops: vec![LensOp::Put {
                        key: SectionKey::new("beliefs").unwrap(),
                        heading: "Beliefs".into(),
                        markdown: format!("Belief {at}"),
                        basis: Basis::default(),
                        expected: None,
                    }],
                }],
                at,
            )
        };
        let a = perspective("Outlook", 300);
        let b = perspective("Different title", 400);
        assert_eq!(a[0].record_id, b[0].record_id);
        assert!(matches!(
            b[0].outcomes[0].outcome,
            OpOutcome::SkippedStale { .. }
        ));
        let all_refused = file_in(
            &store,
            &turn("msg-x"),
            vec![PageDelta {
                target: PageTarget::Create {
                    kind: PageKind::Subject,
                    title: "Empty".into(),
                    anchors: vec![],
                },
                ops: vec![LensOp::Put {
                    key: SectionKey::new("facts").unwrap(),
                    heading: "Facts".into(),
                    markdown: "no basis".into(),
                    basis: Basis::default(),
                    expected: None,
                }],
            }],
            500,
        );
        assert!(all_refused[0].record_id.is_empty());
        assert!(matches!(
            all_refused[0].outcomes[0].outcome,
            OpOutcome::RefusedBasis { .. }
        ));
    }

    #[test]
    fn history_uses_the_heading_recorded_for_each_section_change() {
        let (_dir, store) = store();
        let mut op = put("facts", "Revenue rose.", None);
        if let LensOp::Put { heading, .. } = &mut op {
            *heading = "Reported annual revenue".into();
        }
        let filed = file_in(
            &store,
            &turn("msg-1"),
            vec![create_subject("Apple", vec![op])],
            100,
        );
        let id = &filed[0].record_id;
        let forgotten = store
            .transact(|write| write.forget_section(LOUPIST, id, "facts", 200))
            .unwrap();
        let check = |page: &PageRead| {
            for entry in &page.history {
                assert_eq!(
                    serde_json::to_value(entry).unwrap()["sectionHeading"],
                    "Reported annual revenue",
                    "{}",
                    entry.outcome
                );
            }
        };
        check(&forgotten);
        assert!(!forgotten
            .delivery_text()
            .unwrap()
            .contains("Reported annual revenue"));
        let forget_op = &forgotten.history[0].op_id;
        let undo = store
            .transact(|write| write.undo_op(LOUPIST, forget_op, 300))
            .unwrap();
        check(&undo);
        store
            .transact(|write| {
                write.tx.execute(
                    "INSERT INTO knowledge_lens_log
                        (op_id, loupist_id, record_id, op_json, outcome, section_key, origin, created_at_ms)
                     SELECT ?1, loupist_id, record_id, op_json, outcome, section_key, origin, 400
                     FROM knowledge_lens_log WHERE op_id = ?2",
                    params![mint_id("lop"), forget_op],
                )?;
                Ok(())
            })
            .unwrap();
        let legacy = read(&store, id);
        assert_eq!(
            serde_json::to_value(&legacy.history[0]).unwrap()["sectionHeading"],
            "Facts"
        );
    }

    #[test]
    fn forget_blocks_later_loupist_puts_and_undo_restores_until_a_later_edit() {
        let (_dir, store) = store();
        let filed = file_in(
            &store,
            &turn("msg-1"),
            vec![create_subject("NVIDIA", vec![put("facts", "A", None)])],
            100,
        );
        let id = filed[0].record_id.clone();
        let forgotten = store
            .transact(|write| write.forget_section(LOUPIST, &id, "facts", 200))
            .unwrap();
        assert!(forgotten.body.sections().is_empty());
        let refused = file_in(
            &store,
            &FilingOrigin::Learning {
                review_id: "r".into(),
            },
            vec![existing(&id, vec![put("facts", "A again", None)])],
            300,
        );
        assert!(matches!(
            refused[0].outcomes[0].outcome,
            OpOutcome::RefusedForgotten { .. }
        ));
        let page = read(&store, &id);
        assert_eq!(page.history[0].outcome, "refused_forgotten");
        let forget_op = page.history[1].op_id.clone();
        assert_eq!(page.history[1].outcome, "retired");
        let back = store
            .transact(|write| write.undo_op(LOUPIST, &forget_op, 400))
            .unwrap();
        assert_eq!(back.body.sections()[0].markdown, "A");
        assert_eq!(
            back.history[0].undoes_op_id.as_deref(),
            Some(forget_op.as_str())
        );
        assert!(matches!(
            store.transact(|write| write.undo_op(LOUPIST, &forget_op, 450)),
            Err(KnowledgeError::Invalid(_))
        ));
        // The key is the user's again: a learning put lands.
        let relearned = file_in(
            &store,
            &FilingOrigin::Learning {
                review_id: "r2".into(),
            },
            vec![existing(
                &id,
                vec![put("facts", "A2", Some(digest(&back, "facts")))],
            )],
            500,
        );
        assert!(relearned[0].changed);
        let undo_of_restore =
            store.transact(|write| write.undo_op(LOUPIST, &back.history[0].op_id, 600));
        assert!(matches!(undo_of_restore, Err(KnowledgeError::Invalid(_))));
        // A user put of a new key is undone by retiring it.
        let user_put = file_in(
            &store,
            &user(),
            vec![existing(&id, vec![put("views", "Mine", None)])],
            700,
        );
        let undone = store
            .transact(|write| write.undo_op(LOUPIST, &user_put[0].outcomes[0].op_id, 800))
            .unwrap();
        assert!(undone
            .body
            .sections()
            .iter()
            .all(|s| s.key.as_str() != "views"));
    }

    #[test]
    fn a_name_binds_to_a_node_only_when_the_world_spells_it_so() {
        let (_dir, store) = store();
        let world = store
            .create_record(CreateRecord {
                loupist_id: LOUPIST.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        let subject = |message: &str, name: &str, at_ms| {
            let filed = file_in(
                &store,
                &turn(message),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Subject,
                        title: name.to_owned(),
                        anchors: vec![AnchorInput::Name { name: name.into() }],
                    },
                    ops: vec![put("facts", "A", None)],
                }],
                at_ms,
            );
            filed[0].record_id.clone()
        };
        let node_of = |id: &str| read(&store, id).anchors[0].node_id.clone();
        let node = |id: &str, name: &str, aliases: &[&str]| GraphNode {
            id: id.into(),
            name: name.into(),
            aliases: aliases.iter().map(|a| (*a).to_owned()).collect(),
            description: String::new(),
            kind: "Organization".into(),
            source_role: "subject".into(),
            properties: Default::default(),
        };
        let seal = |nodes: Vec<GraphNode>, at_ms| {
            let head: Option<String> = store
                .read(|w| {
                    Ok(w.tx
                        .query_row(
                            "SELECT revision_id FROM knowledge_record_heads WHERE record_id = ?1",
                            [&world.record_id],
                            |row| row.get(0),
                        )
                        .optional()?)
                })
                .unwrap();
            store
                .seal_world(SealWorld {
                    loupist_id: LOUPIST.into(),
                    record_id: world.record_id.clone(),
                    expected_revision_id: head,
                    at_ms,
                    nodes,
                    claims: Vec::new(),
                    annotations: Vec::new(),
                    dependencies: Vec::new(),
                })
                .unwrap();
        };
        seal(vec![node("nod_hana", "Hana", &[])], 2);
        let hana = subject("m1", "Hana", 3);
        assert_eq!(node_of(&hana).as_deref(), Some("nod_hana"));
        // "Hana Co." is the same subject as the page already anchored to Hana.
        let refused = store.transact(|write| {
            write.file(
                LOUPIST,
                &turn("m2"),
                vec![PageDelta {
                    target: PageTarget::Create {
                        kind: PageKind::Subject,
                        title: "Hana Co.".into(),
                        anchors: vec![AnchorInput::Name {
                            name: "Hana Co.".into(),
                        }],
                    },
                    ops: vec![put("facts", "A", None)],
                }],
                4,
            )
        });
        match refused {
            Err(crate::knowledge::KnowledgeError::ExistingPage { record_id, title }) => {
                assert_eq!(record_id, hana);
                assert_eq!(title, "Hana");
            }
            other => panic!("expected existing_page, got {other:?}"),
        }
        let other = subject("m-other", "Nordic Auto", 5);
        assert_ne!(other, hana);
        assert_eq!(node_of(&other), None);
        let suffixed = subject("m3", "Halvorsen Cellworks ASA", 6);
        assert_eq!(node_of(&suffixed), None);
        // A shared entity key does not store the node. The anchor links when
        // the World stores that spelling.
        seal(
            vec![
                node("nod_hana", "Hana", &[]),
                node("nod_hana_co", "Hana Company", &["Hana Co."]),
                node("nod_h", "Halvorsen Cellworks", &[]),
            ],
            7,
        );
        assert_eq!(node_of(&suffixed), None);
        seal(
            vec![
                node("nod_hana", "Hana", &[]),
                node("nod_hana_co", "Hana Company", &["Hana Co."]),
                node("nod_h", "Halvorsen Cellworks", &["Halvorsen Cellworks ASA"]),
            ],
            8,
        );
        assert_eq!(node_of(&suffixed).as_deref(), Some("nod_h"));
        assert_eq!(node_of(&other), None);
        assert_eq!(node_of(&hana).as_deref(), Some("nod_hana"));
        assert_eq!(subject("m5", "Hana", 9), hana);
    }

    #[test]
    fn subject_spellings_resolve_to_one_page_and_a_second_create_is_refused() {
        let (_dir, store) = store();
        let first = file_in(
            &store,
            &turn("m1"),
            vec![create_subject("Apple", vec![put("facts", "A", None)])],
            1,
        );
        let id = first[0].record_id.clone();
        let resolve = |title: &str| {
            store
                .read(|write| {
                    let mut world = None;
                    super::matching_subject(
                        write.tx,
                        LOUPIST,
                        title,
                        &[AnchorInput::Name {
                            name: title.to_string(),
                        }],
                        &mut world,
                    )
                })
                .unwrap()
        };
        for title in ["Apple", "Apple Inc.", "Apple Inc. (AAPL)"] {
            let once = resolve(title);
            let twice = resolve(title);
            assert_eq!(once, twice, "{title}");
            assert_eq!(
                once.as_ref().map(|page| page.0.as_str()),
                Some(id.as_str()),
                "{title}"
            );
            assert_eq!(
                once.as_ref().map(|page| page.1.as_str()),
                Some("Apple"),
                "{title}"
            );
        }
        let second = store.transact(|write| {
            write.file(
                LOUPIST,
                &turn("m2"),
                vec![create_subject("Apple Inc.", vec![put("facts", "B", None)])],
                2,
            )
        });
        match second {
            Err(crate::knowledge::KnowledgeError::ExistingPage { record_id, title }) => {
                assert_eq!(record_id, id);
                assert_eq!(title, "Apple");
            }
            other => panic!("expected existing_page, got {other:?}"),
        }
        let third = store.transact(|write| {
            write.file(
                LOUPIST,
                &turn("m3"),
                vec![create_subject(
                    "Apple Inc. (AAPL)",
                    vec![put("drivers", "C", None)],
                )],
                3,
            )
        });
        match third {
            Err(crate::knowledge::KnowledgeError::ExistingPage { record_id, .. }) => {
                assert_eq!(record_id, id)
            }
            other => panic!("expected existing_page, got {other:?}"),
        }
        assert_eq!(read(&store, &id).body.sections().len(), 1);
    }

    #[test]
    fn world_links_need_known_nodes_and_resolve_pending_anchors() {
        let (_dir, store) = store();
        let world = store
            .create_record(CreateRecord {
                loupist_id: LOUPIST.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        let node = GraphNode {
            id: "nod_1".into(),
            name: "NVIDIA".into(),
            aliases: vec!["NVDA".into()],
            description: String::new(),
            kind: "Organization".into(),
            source_role: "subject".into(),
            properties: Default::default(),
        };
        let filed = file_in(
            &store,
            &turn("m"),
            vec![PageDelta {
                target: PageTarget::Create {
                    kind: PageKind::Subject,
                    title: "Chips".into(),
                    anchors: vec![AnchorInput::Name {
                        name: "nvda".into(),
                    }],
                },
                ops: vec![put("facts", "A", None)],
            }],
            5,
        );
        let id = filed[0].record_id.clone();
        assert!(read(&store, &id).anchors[0].node_id.is_none());
        let unknown = file_in(
            &store,
            &turn("m2"),
            vec![existing(&id, vec![put("views", "[x](world:nod_1)", None)])],
            6,
        );
        assert_eq!(unknown[0].outcomes[0].outcome, OpOutcome::RefusedText);
        assert!(!unknown[0].changed);
        store
            .seal_world(SealWorld {
                loupist_id: LOUPIST.into(),
                record_id: world.record_id,
                expected_revision_id: None,
                at_ms: 7,
                nodes: vec![node.clone()],
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap();
        // The earlier day still has the unresolved name; the publication binds it.
        store
            .read(|w| {
                let before = w.read_lens_page_as_of(LOUPIST, &id, 6, None)?;
                let after = w.read_lens_page_as_of(LOUPIST, &id, 7, None)?;
                assert!(before.anchors[0].node_id.is_none());
                assert_eq!(after.anchors[0].node_id.as_deref(), Some(node.id.as_str()));
                assert_ne!(before.revision_id, after.revision_id);
                assert_eq!(after.updated_at_ms, 7);
                Ok(())
            })
            .unwrap();
        // The publication itself resolved the anchor; a second pass finds nothing pending.
        let resolved = store
            .transact(|write| resolve_anchors(write.tx, LOUPIST, std::slice::from_ref(&node), 7))
            .unwrap();
        assert_eq!(resolved, 0);
        file_in(
            &store,
            &turn("m3"),
            vec![existing(&id, vec![put("views", "[x](world:nod_1)", None)])],
            8,
        );
        let page = read(&store, &id);
        assert!(page
            .anchors
            .iter()
            .any(|a| a.role == AnchorRole::Mention && a.node_id.as_deref() == Some("nod_1")));
        assert_eq!(page.anchors[0].node_id.as_deref(), Some("nod_1"));
        let pages = store
            .read(|write| write.pages_for_node(LOUPIST, "nod_1"))
            .unwrap();
        assert_eq!(pages[0].record_id, id);
        let portable = file_in(
            &store,
            &turn("m4"),
            vec![PageDelta {
                target: PageTarget::Create {
                    kind: PageKind::Method,
                    title: "Method".into(),
                    anchors: vec![],
                },
                ops: vec![LensOp::Put {
                    key: SectionKey::new("steps").unwrap(),
                    heading: "Steps".into(),
                    markdown: "[x](world:nod_1)".into(),
                    basis: Basis::default(),
                    expected: None,
                }],
            }],
            9,
        );
        assert!(portable[0].record_id.is_empty());
        assert_eq!(portable[0].outcomes[0].outcome, OpOutcome::RefusedText);
    }

    fn seal(
        store: &KnowledgeStore,
        loupist: &str,
        node_id: &str,
    ) -> crate::knowledge::WorldRevision {
        let world = store
            .create_record(CreateRecord {
                loupist_id: loupist.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        store
            .seal_world(SealWorld {
                loupist_id: loupist.into(),
                record_id: world.record_id,
                expected_revision_id: None,
                at_ms: 2,
                nodes: vec![GraphNode {
                    id: node_id.into(),
                    name: node_id.to_uppercase(),
                    aliases: vec![],
                    description: String::new(),
                    kind: "Organization".into(),
                    source_role: "subject".into(),
                    properties: Default::default(),
                }],
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap()
    }

    fn retain(store: &KnowledgeStore) -> crate::knowledge::RetainedSource {
        let bytes = b"account text";
        store
            .retain_new_source(RetainNewSource {
                origin: None,
                loupist_id: LOUPIST.into(),
                at_ms: 2,
                title: "Notes".into(),
                source_class: SourceClass::UserStatement,
                origin_locator: "pasted".into(),
                provider_identity: "editor".into(),
                authorship: Authorship::User,
                coverage: Coverage::IncludedFull,
                origin_chat_id: None,
                request_ref: None,
                declared_digest: None,
                publication_time: None,
                material: Some(RetainMaterial {
                    media_type: "text/plain".into(),
                    role: RepresentationRole::Original,
                    document_id: "notes.txt".into(),
                    parser_version: None,
                    parent_representation_id: None,
                    input_span_ids: Vec::new(),
                    bytes: bytes.to_vec(),
                    selector: Selector::ByteRange {
                        start: 0,
                        end: bytes.len() as u64,
                    },
                    context_note: "Original text".into(),
                }),
            })
            .unwrap()
    }

    /// A delta of `kind` carrying `text` in one field; `page` is an existing
    /// page of that kind when the field needs one.
    fn delta_with(kind: PageKind, field: &str, text: &str, page: Option<&PageRead>) -> PageDelta {
        let basis = if matches!(kind, PageKind::Subject | PageKind::Idea) {
            claim()
        } else {
            Basis::default()
        };
        let target = match page {
            Some(page) => PageTarget::Existing {
                record_id: page.record_id.clone(),
            },
            None => PageTarget::Create {
                kind,
                title: if field == "title" {
                    text.into()
                } else {
                    "Page".into()
                },
                anchors: vec![],
            },
        };
        let op = match field {
            "title" | "markdown" => LensOp::Put {
                key: SectionKey::new("facts").unwrap(),
                heading: "Facts".into(),
                markdown: if field == "markdown" {
                    text.into()
                } else {
                    "ok".into()
                },
                basis,
                expected: None,
            },
            "heading" => LensOp::Put {
                key: SectionKey::new("facts").unwrap(),
                heading: text.into(),
                markdown: "ok".into(),
                basis,
                expected: None,
            },
            "uncertainty" => LensOp::Put {
                key: SectionKey::new("views").unwrap(),
                heading: "Views".into(),
                markdown: "ok".into(),
                basis: Basis {
                    refs: vec![BasisRef::Page {
                        record_id: "rec_x".into(),
                        section_key: None,
                    }],
                    uncertainty: Some(text.into()),
                },
                expected: None,
            },
            "summary" => LensOp::Summary { text: text.into() },
            "why" => LensOp::Retire {
                key: SectionKey::new("facts").unwrap(),
                expected: page
                    .map(|page| digest(page, "facts"))
                    .unwrap_or_else(|| "0".repeat(64)),
                why: text.into(),
            },
            other => panic!("{other}"),
        };
        PageDelta {
            target,
            ops: vec![op],
        }
    }

    #[test]
    fn private_references_are_refused_in_every_text_of_every_kind() {
        let (_dir, store) = store();
        let sealed = seal(&store, LOUPIST, "nod_1");
        let source = retain(&store);
        let forbidden = [
            "See journal://private".to_string(),
            "See [[journal:private]]".to_string(),
            format!("Cite jnl_{}.", "ab".repeat(16)),
            format!("After snapshot {}.", sealed.snapshot_id),
            format!("Open world {}.", sealed.record_id),
            format!("Use revision {}.", sealed.revision_id),
            format!("Open module rec_{}.", "cd".repeat(16)),
            "See world://accounts".to_string(),
            "See [[world:accounts]]".to_string(),
        ];
        let kinds = [
            PageKind::Perspective,
            PageKind::Method,
            PageKind::Subject,
            PageKind::Idea,
        ];
        for kind in kinds {
            let page = file_in(
                &store,
                &user(),
                vec![delta_with(kind, "markdown", "A plain section.", None)],
                3,
            );
            let page = read(&store, &page[0].record_id);
            for text in &forbidden {
                for field in [
                    "title",
                    "heading",
                    "markdown",
                    "uncertainty",
                    "summary",
                    "why",
                ] {
                    let existing = (field != "title").then_some(&page);
                    let refused = file_in(
                        &store,
                        &user(),
                        vec![delta_with(kind, field, text, existing)],
                        4,
                    );
                    assert_eq!(
                        refused[0].outcomes[0].outcome,
                        OpOutcome::RefusedText,
                        "{kind:?} {field} {text}"
                    );
                    assert!(!refused[0].changed, "{kind:?} {field} {text}");
                }
            }
            let stored = read(&store, &page.record_id).delivery_text().unwrap();
            assert!(!stored.contains(&sealed.snapshot_id));
            assert!(!stored.contains(&sealed.revision_id));
            assert!(!stored.contains("journal"));
            // A Source record id is an ordinary link and stays.
            let kept = file_in(
                &store,
                &user(),
                vec![existing(
                    &page.record_id,
                    vec![LensOp::Put {
                        key: SectionKey::new("sources").unwrap(),
                        heading: "Sources".into(),
                        markdown: format!("See {}", source.record_id),
                        basis: if matches!(kind, PageKind::Subject | PageKind::Idea) {
                            claim()
                        } else {
                            Basis::default()
                        },
                        expected: None,
                    }],
                )],
                5,
            );
            assert!(kept[0].changed, "{kind:?}");
            assert!(read(&store, &page.record_id)
                .delivery_text()
                .unwrap()
                .contains(&source.record_id));
        }
        let principle = store.transact(|write| {
            crate::knowledge::principles::principle_save(
                write.tx,
                LOUPIST,
                None,
                None,
                crate::knowledge::PrincipleInput {
                    kind: None,
                    title: None,
                    statement: "Check cash".into(),
                    why: Some(format!("Because of {}", sealed.snapshot_id)),
                    example: None,
                    origin: "settings".into(),
                    origin_chat_id: None,
                    origin_message_id: None,
                },
                6,
            )
        });
        assert!(matches!(principle, Err(KnowledgeError::LensBodyForbidden)));
    }

    #[test]
    fn node_keys_parse_a_world_revision_once_and_know_which_nodes_it_holds() {
        let (_dir, store) = store();
        let loupist = "loupist-keys";
        let revision = seal(&store, loupist, "acme");
        let computed = || super::super::identity::KEY_COMPUTATIONS.with(|count| count.get());
        let keys = |nodes: &[&str]| -> BTreeMap<String, BTreeSet<String>> {
            store
                .read(|read| {
                    world_identity(read.tx, loupist, |world| {
                        nodes
                            .iter()
                            .filter_map(|id| Some(((*id).to_owned(), world.keys(id)?.clone())))
                            .collect()
                    })
                })
                .unwrap()
                .unwrap_or_default()
        };
        let before = computed();
        let first = keys(&["acme", "ghost"]);
        assert_eq!(first.keys().collect::<Vec<_>>(), ["acme"]);
        assert_eq!(first["acme"], BTreeSet::from(["acme".to_owned()]));
        assert_eq!(computed(), before + 1, "one node's keys computed");
        assert_eq!(keys(&["acme"]), first);
        assert_eq!(computed(), before + 1, "the second read reuses them");
        // A new revision is parsed again, and only the nodes asked about are keyed.
        let world = revision.record_id.clone();
        store
            .seal_world(SealWorld {
                loupist_id: loupist.into(),
                record_id: world,
                expected_revision_id: Some(revision.revision_id),
                at_ms: 3,
                nodes: ["acme", "beta"]
                    .iter()
                    .map(|id| GraphNode {
                        id: (*id).into(),
                        name: format!("{} Inc.", id.to_uppercase()),
                        aliases: vec![],
                        description: String::new(),
                        kind: "Organization".into(),
                        source_role: "subject".into(),
                        properties: Default::default(),
                    })
                    .collect(),
                claims: Vec::new(),
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap();
        assert_eq!(keys(&["beta"])["beta"], BTreeSet::from(["beta".to_owned()]));
        assert_eq!(computed(), before + 2);
        // Components key every node of the revision once, then are kept.
        let component = |node: &str| {
            store
                .read(|read| world_identity(read.tx, loupist, |world| world.component(node)))
                .unwrap()
                .flatten()
        };
        assert_eq!(component("acme").as_deref(), Some("acme"));
        assert_eq!(
            computed(),
            before + 3,
            "the other node keyed for the components"
        );
        assert_eq!(component("beta").as_deref(), Some("beta"));
        assert_eq!(component("ghost"), None);
        assert_eq!(computed(), before + 3);
    }

    /// A span of a retained Source, as a turn cites it.
    fn span_of(source: &crate::knowledge::RetainedSource) -> BasisRef {
        BasisRef::Span {
            record_id: source.record_id.clone(),
            revision_digest: source.revision_digest.clone(),
            span_id: source.span_id.clone().unwrap(),
        }
    }

    /// An idea page named after `company`, citing `span`; its anchor stays pending.
    fn pending_page(store: &KnowledgeStore, company: &str, span: &BasisRef) -> String {
        let filed = file_in(
            store,
            &turn(&format!("m-{company}")),
            vec![PageDelta {
                target: PageTarget::Create {
                    kind: PageKind::Idea,
                    title: format!("{company} thesis"),
                    anchors: vec![AnchorInput::Name {
                        name: company.into(),
                    }],
                },
                ops: vec![LensOp::Put {
                    key: SectionKey::new("thesis").unwrap(),
                    heading: "Thesis".into(),
                    markdown: "Margins follow utilization.".into(),
                    basis: Basis {
                        refs: vec![span.clone()],
                        uncertainty: None,
                    },
                    expected: None,
                }],
            }],
            5,
        );
        let id = filed[0].record_id.clone();
        assert!(read(store, &id).anchors[0].node_id.is_none());
        id
    }

    fn company_node(id: &str, name: &str) -> GraphNode {
        GraphNode {
            id: id.into(),
            name: name.into(),
            aliases: vec![],
            description: String::new(),
            kind: "Organization".into(),
            source_role: "subject".into(),
            properties: Default::default(),
        }
    }

    /// A claim between `from` and `to` whose evidence cites `span`.
    fn claim_citing(id: &str, from: &str, to: &str, span: &BasisRef) -> GraphClaim {
        let BasisRef::Span { span_id, .. } = span else {
            unreachable!()
        };
        GraphClaim {
            id: id.into(),
            proposition: format!("{from} supplies {to}"),
            attribution: "report".into(),
            relation: "supplies".into(),
            endpoints: vec![
                ClaimEndpoint {
                    node_id: from.into(),
                    role: "source".into(),
                },
                ClaimEndpoint {
                    node_id: to.into(),
                    role: "target".into(),
                },
            ],
            qualifiers: Vec::new(),
            evidence: vec![crate::knowledge::EvidenceBinding {
                span_id: span_id.clone(),
                role: crate::knowledge::BindingRole::ExtractedFrom,
                attribution: "report".into(),
                figure_check: None,
                passage: None,
            }],
            status: ClaimStatus::Active,
            recorded_at_ms: Some(7),
            publication_time: None,
            effective_time: None,
            valid_at: None,
            invalid_at: None,
            expired_at: None,
        }
    }

    fn seal_with_claims(store: &KnowledgeStore, nodes: Vec<GraphNode>, claims: Vec<GraphClaim>) {
        let world = store
            .create_record(CreateRecord {
                loupist_id: LOUPIST.into(),
                kind: RecordKind::World,
                title: "World".into(),
                at_ms: 1,
            })
            .unwrap();
        store
            .seal_world(SealWorld {
                loupist_id: LOUPIST.into(),
                record_id: world.record_id,
                expected_revision_id: None,
                at_ms: 7,
                nodes,
                claims,
                annotations: Vec::new(),
                dependencies: Vec::new(),
            })
            .unwrap();
    }

    fn anchor_node(store: &KnowledgeStore, record_id: &str) -> Option<String> {
        read(store, record_id).anchors[0].node_id.clone()
    }

    #[test]
    fn a_source_the_page_cites_never_binds_its_anchor() {
        let (_dir, store) = store();
        let report = span_of(&retain(&store));
        let page = pending_page(&store, "Halvorsen Cellworks", &report);
        // Extraction canonicalized the company with its legal form and drew a
        // claim from the report the page cites. Only an exact spelling binds:
        // the anchor stays pending, and a later create under the World's name
        // is a page of its own, not this one.
        seal_with_claims(
            &store,
            vec![
                company_node("nod_h", "Halvorsen Cellworks ASA"),
                company_node("nod_m", "Meridian Motors"),
            ],
            vec![claim_citing("clm_1", "nod_h", "nod_m", &report)],
        );
        assert_eq!(anchor_node(&store, &page), None);
        let filed = file_in(
            &store,
            &turn("m-later"),
            vec![create_subject(
                "Halvorsen Cellworks ASA",
                vec![put("facts", "Listed in Oslo.", None)],
            )],
            8,
        );
        assert!(filed[0].created);
        assert_ne!(filed[0].record_id, page);
        assert_eq!(
            anchor_node(&store, &filed[0].record_id).as_deref(),
            Some("nod_h")
        );
        let pages = store
            .read(|write| write.pages_for_node(LOUPIST, "nod_h"))
            .unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].record_id, filed[0].record_id);
        assert_eq!(anchor_node(&store, &page), None);
    }

    #[test]
    fn world_links_are_allowed_only_on_local_pages_to_this_loupists_nodes() {
        let (_dir, store) = store();
        seal(&store, LOUPIST, "nod_1");
        seal(&store, "loupist-b", "nod_b");
        // Every link form a Markdown reader resolves counts, whatever the scheme's case.
        for kind in [PageKind::Perspective, PageKind::Method] {
            for link in [
                "[x](world:nod_1)",
                "See [Ada][a].\n\n[a]: world:nod_1",
                "<world:nod_1>",
                "[x](WORLD:nod_1)",
            ] {
                let refused = file_in(
                    &store,
                    &user(),
                    vec![delta_with(kind, "markdown", link, None)],
                    3,
                );
                assert!(refused[0].record_id.is_empty(), "{kind:?} {link}");
                assert_eq!(
                    refused[0].outcomes[0].outcome,
                    OpOutcome::RefusedText,
                    "{kind:?} {link}"
                );
            }
        }
        for kind in [PageKind::Subject, PageKind::Idea] {
            let filed = file_in(
                &store,
                &user(),
                vec![delta_with(kind, "markdown", "[x](world:nod_1)", None)],
                3,
            );
            let page = read(&store, &filed[0].record_id);
            assert!(page
                .anchors
                .iter()
                .any(|a| a.role == AnchorRole::Mention && a.node_id.as_deref() == Some("nod_1")));
            for link in [
                "[x](world:nod_b)",
                "[x](world:nod_missing)",
                "See [it][b].\n\n[b]: world:nod_missing",
            ] {
                let refused = file_in(
                    &store,
                    &user(),
                    vec![delta_with(kind, "markdown", link, Some(&page))],
                    4,
                );
                assert_eq!(
                    refused[0].outcomes[0].outcome,
                    OpOutcome::RefusedText,
                    "{kind:?} {link}"
                );
            }
        }
    }

    #[test]
    fn archive_hides_backlinks_and_restore_refuses_a_taken_title() {
        let (_dir, store) = store();
        let method = |title: &str, markdown: String| PageDelta {
            target: PageTarget::Create {
                kind: PageKind::Method,
                title: title.into(),
                anchors: vec![],
            },
            ops: vec![LensOp::Put {
                key: SectionKey::new("steps").unwrap(),
                heading: "Steps".into(),
                markdown,
                basis: Basis::default(),
                expected: None,
            }],
        };
        let related = file_in(&store, &user(), vec![method("Related", "x".into())], 1);
        let related_id = related[0].record_id.clone();
        let main = file_in(
            &store,
            &user(),
            vec![method(
                "Main",
                format!("Start from [Related](lens:{related_id})."),
            )],
            2,
        );
        let main_id = main[0].record_id.clone();
        assert_eq!(read(&store, &main_id).links[0].record_id, related_id);
        assert_eq!(read(&store, &related_id).backlinks[0].record_id, main_id);
        store
            .transact(|write| write.set_lens_archived(LOUPIST, &main_id, true, "Hide.", 3, "user"))
            .unwrap();
        assert!(read(&store, &related_id).backlinks.is_empty());
        let again = file_in(&store, &user(), vec![method("main", "fresh".into())], 4);
        assert_ne!(again[0].record_id, main_id);
        assert!(matches!(
            store.transact(
                |write| write.set_lens_archived(LOUPIST, &main_id, false, "Back.", 5, "user")
            ),
            Err(KnowledgeError::Invalid(_))
        ));
    }

    #[test]
    fn archive_invalidates_pins_and_preserves_the_retained_lens_publication() {
        let (_dir, store) = store();
        let filed = file_in(
            &store,
            &user(),
            vec![PageDelta {
                target: PageTarget::Create {
                    kind: PageKind::Idea,
                    title: "Demand".into(),
                    anchors: Vec::new(),
                },
                ops: vec![LensOp::Summary {
                    text: "Earlier assessment.".into(),
                }],
            }],
            1,
        );
        let id = &filed[0].record_id;
        file_in(
            &store,
            &user(),
            vec![existing(
                id,
                vec![LensOp::Summary {
                    text: "Revised assessment.".into(),
                }],
            )],
            2,
        );
        let pin = store
            .read(|write| super::super::call_read::CallReadPin::acquire(write.tx, LOUPIST, None))
            .unwrap();
        store
            .transact(|write| {
                write.set_lens_archived(LOUPIST, id, true, "Archive for later.", 3, "user")?;
                assert!(matches!(
                    pin.validate(write.tx, LOUPIST, None),
                    Err(KnowledgeError::Invalid("memory_revision_expired"))
                ));
                assert!(matches!(
                    write.require_active_lens(LOUPIST, id),
                    Err(KnowledgeError::NotFound)
                ));
                Ok(())
            })
            .unwrap();
        for restore in [false, true] {
            store
                .transact(|write| {
                    if restore {
                        write.set_lens_archived(LOUPIST, id, false, "Restore.", 4, "user")?;
                    }
                    let historical = write.read_lens_page_as_of(LOUPIST, id, 1, None)?;
                    assert_eq!(historical.body.summary(), "Earlier assessment.");
                    Ok(())
                })
                .unwrap();
        }
    }

    #[test]
    fn index_entries_carry_summary_section_count_and_map_names() {
        let (_dir, store) = store();
        file_in(
            &store,
            &turn("m"),
            vec![create_subject(
                "NVIDIA",
                vec![
                    put("facts", "A", None),
                    LensOp::Summary {
                        text: "GPU maker.".into(),
                    },
                ],
            )],
            1,
        );
        let entries = store.read(|write| write.lens_index(LOUPIST)).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].summary, "GPU maker.");
        assert_eq!(entries[0].section_count, 1);
        assert_eq!(entries[0].map_names, vec!["nvidia".to_string()]);
    }

    fn learning_run_undo(
        store: &KnowledgeStore,
        message_id: &str,
    ) -> Option<crate::knowledge::MessageUndo> {
        use std::collections::BTreeMap;

        use crate::scheduled_tasks::types::*;

        let sqlite = store.app_store();
        if sqlite.get_loupist(LOUPIST).unwrap().is_none() {
            sqlite
                .create_loupist(&crate::test_fixtures::loupist_profile(LOUPIST))
                .unwrap();
        }
        for task in sqlite.scheduled_tasks_list(LOUPIST).unwrap() {
            for run in sqlite.scheduled_task_runs(LOUPIST, &task.id).unwrap() {
                if run.message_id.as_deref() == Some(message_id) {
                    return run.undo;
                }
            }
        }
        let task = sqlite
            .scheduled_task_create(
                LOUPIST,
                TaskDraft {
                    title: "Learn".into(),
                    prompt: "Learn the filing.".into(),
                    schedule: Schedule::Interval { every_minutes: 60 },
                    target: TaskTarget::NewChat,
                    model_profile_id: "fixture/model".into(),
                    thinking_level: "off".into(),
                    run_options: BTreeMap::new(),
                    use_memory: true,
                    update_memory: false,
                    status: TaskStatus::Active,
                },
                1_000,
            )
            .unwrap();
        let (claim, ()) = sqlite
            .scheduled_task_claim_with(LOUPIST, &task.id, 1_100, true, |_| Ok(()))
            .unwrap()
            .unwrap();
        sqlite
            .scheduled_task_finish(
                LOUPIST,
                &claim.run.run_id,
                RunStatus::Succeeded,
                None,
                1_200,
            )
            .unwrap();
        sqlite
            .scheduled_run_result(LOUPIST, &claim.run.run_id, "Learned it.", message_id, None)
            .unwrap();
        sqlite
            .scheduled_task_runs(LOUPIST, &task.id)
            .unwrap()
            .into_iter()
            .find(|run| run.message_id.as_deref() == Some(message_id))
            .and_then(|run| run.undo)
    }

    fn section_markdown(page: &PageRead, key: &str) -> Option<String> {
        page.body
            .sections()
            .iter()
            .find(|section| section.key.as_str() == key)
            .map(|section| section.markdown.clone())
    }

    #[test]
    fn undo_message_restores_what_that_run_wrote_and_keeps_a_later_edit() {
        for edit_since in [false, true] {
            let (directory, store) = store();
            let filed = file_in(
                &store,
                &turn("earlier"),
                vec![create_subject(
                    "Northwind",
                    vec![
                        put("base", "original", None),
                        put("stay", "untouched", None),
                    ],
                )],
                100,
            );
            let id = filed[0].record_id.clone();
            let base = digest(&read(&store, &id), "base");
            file_in(
                &store,
                &turn("run-1"),
                vec![existing(
                    &id,
                    vec![
                        put("base", "from-run", Some(base)),
                        put("added", "from-run", None),
                    ],
                )],
                200,
            );
            if edit_since {
                let current = digest(&read(&store, &id), "base");
                file_in(
                    &store,
                    &turn("later"),
                    vec![existing(&id, vec![put("base", "edited", Some(current))])],
                    300,
                );
            }
            let result = store
                .transact(|write| write.undo_message(LOUPIST, "run-1", 400))
                .unwrap();
            let page = read(&store, &id);
            assert_eq!(
                section_markdown(&page, "stay").as_deref(),
                Some("untouched")
            );
            assert!(section_markdown(&page, "added").is_none());
            if edit_since {
                assert_eq!(result, MessageUndo { undone: 1, kept: 1 });
                assert_eq!(section_markdown(&page, "base").as_deref(), Some("edited"));
            } else {
                assert_eq!(result, MessageUndo { undone: 2, kept: 0 });
                assert_eq!(section_markdown(&page, "base").as_deref(), Some("original"));
            }
            let loaded = learning_run_undo(&store, "run-1");
            assert_eq!(loaded, Some(result));
            let again = store
                .transact(|write| write.undo_message(LOUPIST, "run-1", 500))
                .unwrap();
            assert_eq!(again, result);
            assert_eq!(
                section_markdown(&read(&store, &id), "base"),
                section_markdown(&page, "base")
            );
            let path = directory.path().join("knowledge.sqlite");
            drop(store);
            let store = KnowledgeStore::open(&path).unwrap();
            let reloaded = read(&store, &id);
            assert_eq!(
                section_markdown(&reloaded, "base"),
                section_markdown(&page, "base")
            );
            assert!(section_markdown(&reloaded, "added").is_none());
            assert_eq!(
                section_markdown(&reloaded, "stay").as_deref(),
                Some("untouched")
            );
            assert_eq!(learning_run_undo(&store, "run-1"), Some(result));
            let after_restart = store
                .transact(|write| write.undo_message(LOUPIST, "run-1", 600))
                .unwrap();
            assert_eq!(after_restart, result);
            assert_eq!(
                section_markdown(&read(&store, &id), "base"),
                section_markdown(&page, "base")
            );
        }
    }

    #[test]
    fn undo_restores_user_edit_protection_at_the_right_history_cutoff() {
        let (_directory, store) = store();
        let filed = file_in(
            &store,
            &user(),
            vec![create_subject("Northwind", vec![put("base", "mine", None)])],
            100,
        );
        let id = &filed[0].record_id;
        let current = digest(&read(&store, id), "base");
        file_in(
            &store,
            &turn("edit"),
            vec![existing(id, vec![put("base", "agent", Some(current))])],
            200,
        );
        assert_eq!(
            store
                .transact(|write| write.undo_message(LOUPIST, "edit", 300))
                .unwrap(),
            MessageUndo { undone: 1, kept: 0 },
        );
        store
            .read(|write| {
                assert!(user_edits(write.tx, id, Some(250))?.is_empty());
                assert_eq!(user_edits(write.tx, id, Some(300))?.get("base"), Some(&100));
                assert_eq!(user_edits(write.tx, id, None)?.get("base"), Some(&100));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn undoing_the_newer_run_first_lets_the_older_run_restore_the_same_section() {
        let (_directory, store) = store();
        let filed = file_in(
            &store,
            &turn("earlier"),
            vec![create_subject(
                "Northwind",
                vec![put("base", "original", None)],
            )],
            100,
        );
        let id = filed[0].record_id.clone();
        for (run, markdown, at) in [("run-1", "first run", 200), ("run-2", "second run", 300)] {
            let current = digest(&read(&store, &id), "base");
            file_in(
                &store,
                &turn(run),
                vec![existing(&id, vec![put("base", markdown, Some(current))])],
                at,
            );
        }
        let newer = store
            .transact(|write| write.undo_message(LOUPIST, "run-2", 400))
            .unwrap();
        assert_eq!(newer, MessageUndo { undone: 1, kept: 0 });
        assert_eq!(
            section_markdown(&read(&store, &id), "base").as_deref(),
            Some("first run")
        );
        let page = read(&store, &id);
        assert_eq!(page.body.sections()[0].origin, Origin::Loupist);
        let older = store
            .transact(|write| write.undo_message(LOUPIST, "run-1", 500))
            .unwrap();
        assert_eq!(older, MessageUndo { undone: 1, kept: 0 });
        assert_eq!(
            section_markdown(&read(&store, &id), "base").as_deref(),
            Some("original")
        );
    }

    #[test]
    fn a_legacy_undo_marker_keeps_its_counts_on_a_repeat_and_when_the_run_loads() {
        let (directory, store) = store();
        let filed = file_in(
            &store,
            &turn("earlier"),
            vec![create_subject(
                "Northwind",
                vec![
                    put("base", "original", None),
                    put("stay", "untouched", None),
                ],
            )],
            100,
        );
        let id = filed[0].record_id.clone();
        let base = digest(&read(&store, &id), "base");
        file_in(
            &store,
            &turn("run-1"),
            vec![existing(
                &id,
                vec![
                    put("base", "from-run", Some(base)),
                    put("added", "from-run", None),
                ],
            )],
            200,
        );
        let current = digest(&read(&store, &id), "base");
        file_in(
            &store,
            &turn("later"),
            vec![existing(&id, vec![put("base", "edited", Some(current))])],
            300,
        );
        let result = store
            .transact(|write| write.undo_message(LOUPIST, "run-1", 400))
            .unwrap();
        assert_eq!(result, MessageUndo { undone: 1, kept: 1 });
        {
            // The log is append-only. Replace the counted marker with the shape
            // written before counts and message_id were stored.
            let sqlite = store.app_store();
            let mut connection = sqlite.lock().unwrap();
            let tx = connection.transaction().unwrap();
            tx.execute("UPDATE knowledge_erasure SET armed = 1 WHERE id = 1", [])
                .unwrap();
            let (record_id, undoes, at): (String, String, i64) = tx
                .query_row(
                    "SELECT record_id, undoes_op_id, created_at_ms FROM knowledge_lens_log
                     WHERE loupist_id = ?1 AND outcome = 'message_undo'",
                    [LOUPIST],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            tx.execute(
                "DELETE FROM knowledge_lens_log WHERE loupist_id = ?1 AND outcome = 'message_undo'",
                [LOUPIST],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_lens_log
                    (op_id, loupist_id, record_id, op_json, outcome, origin, created_at_ms, undoes_op_id)
                 VALUES ('lop_legacy', ?1, ?2, '{\"op\":\"message_undo\"}', 'message_undo', 'user', ?3, ?4)",
                rusqlite::params![LOUPIST, record_id, at, undoes],
            )
            .unwrap();
            tx.execute("UPDATE knowledge_erasure SET armed = 0 WHERE id = 1", [])
                .unwrap();
            tx.commit().unwrap();
        }
        let again = store
            .transact(|write| write.undo_message(LOUPIST, "run-1", 500))
            .unwrap();
        assert_eq!(again, result);
        assert_eq!(learning_run_undo(&store, "run-1"), Some(result));
        let path = directory.path().join("knowledge.sqlite");
        drop(store);
        let store = KnowledgeStore::open(&path).unwrap();
        assert_eq!(learning_run_undo(&store, "run-1"), Some(result));
        let after_restart = store
            .transact(|write| write.undo_message(LOUPIST, "run-1", 600))
            .unwrap();
        assert_eq!(after_restart, result);
    }

    #[test]
    fn a_legacy_marker_keeps_a_section_an_earlier_undo_already_restored() {
        let (directory, store) = store();
        let filed = file_in(
            &store,
            &turn("earlier"),
            vec![create_subject(
                "Northwind",
                vec![
                    put("base", "original", None),
                    put("stay", "untouched", None),
                ],
            )],
            100,
        );
        let id = filed[0].record_id.clone();
        let base = digest(&read(&store, &id), "base");
        let run = file_in(
            &store,
            &turn("run-1"),
            vec![existing(
                &id,
                vec![
                    put("base", "from-run", Some(base)),
                    put("added", "from-run", None),
                ],
            )],
            200,
        );
        let added = run[0]
            .outcomes
            .iter()
            .find(|op| matches!(op.outcome, OpOutcome::Added { .. }))
            .expect("added section")
            .op_id
            .clone();
        store
            .transact(|write| write.undo_op(LOUPIST, &added, 250))
            .unwrap();
        let result = store
            .transact(|write| write.undo_message(LOUPIST, "run-1", 400))
            .unwrap();
        assert_eq!(result, MessageUndo { undone: 1, kept: 1 });
        {
            let sqlite = store.app_store();
            let mut connection = sqlite.lock().unwrap();
            let tx = connection.transaction().unwrap();
            tx.execute("UPDATE knowledge_erasure SET armed = 1 WHERE id = 1", [])
                .unwrap();
            let (record_id, undoes, at): (String, String, i64) = tx
                .query_row(
                    "SELECT record_id, undoes_op_id, created_at_ms FROM knowledge_lens_log
                     WHERE loupist_id = ?1 AND outcome = 'message_undo'",
                    [LOUPIST],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            tx.execute(
                "DELETE FROM knowledge_lens_log WHERE loupist_id = ?1 AND outcome = 'message_undo'",
                [LOUPIST],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO knowledge_lens_log
                    (op_id, loupist_id, record_id, op_json, outcome, origin, created_at_ms, undoes_op_id)
                 VALUES ('lop_legacy_kept', ?1, ?2, '{\"op\":\"message_undo\"}', 'message_undo', 'user', ?3, ?4)",
                rusqlite::params![LOUPIST, record_id, at, undoes],
            )
            .unwrap();
            tx.execute("UPDATE knowledge_erasure SET armed = 0 WHERE id = 1", [])
                .unwrap();
            tx.commit().unwrap();
        }
        let again = store
            .transact(|write| write.undo_message(LOUPIST, "run-1", 500))
            .unwrap();
        assert_eq!(again, result);
        assert_eq!(learning_run_undo(&store, "run-1"), Some(result));
        let path = directory.path().join("knowledge.sqlite");
        drop(store);
        let store = KnowledgeStore::open(&path).unwrap();
        assert_eq!(learning_run_undo(&store, "run-1"), Some(result));
    }
}
