//! How text that came from a shared pack reaches the model. Every
//! model-facing field a pack supplied — accepted principles, perspective and
//! methods, their titles in the per-turn catalog and related-memory pointers,
//! lens and World search hits, and the shared names, relationships and
//! reference Sources in World reads — arrives inside `<<shared …>>` delimiters
//! that a locked SYSTEM rule explains.
//!
//! Delivery raises the turn's untrusted-text tier (a command asks the user in
//! a card for the rest of the turn) when the model receives a shared item that had a scan finding,
//! or a shared item's full text: a `lens_read` of a shared method or principle,
//! shared names, relationships or summaries from a World read or search, or a
//! pack Source's material. The per-turn context (principles, perspective,
//! catalog and related-memory pointers) of clean items the user accepted is
//! wrapped but pauses nothing, so a Loupist made from a pack stays usable. If
//! the shared lookup fails, every Memory delivery is treated as shared and
//! flagged: wrapped, and the tier raised.
use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::store::SharedWorld;
use crate::app::AppState;
use crate::custom_connections::taint::{DeliveredLinks, TurnTaint};

/// The `from` label when the shared lookup itself failed.
const UNKNOWN_PACK: &str = "a shared Loupist";
/// Fields of a delivered Memory object that carry a pack's own words.
const INLINE_FIELDS: [&str; 7] = [
    "name",
    "description",
    "proposition",
    "attribution",
    "title",
    "snippet",
    "summary",
];

fn source_label(pack: &str) -> String {
    pack.chars()
        .filter(|c| {
            !c.is_control() && !super::scan::hidden_character(*c) && !matches!(c, '"' | '<' | '>')
        })
        .take(120)
        .collect()
}

/// `<<shared id=… from="…">>` … `<<end shared id=…>>`. The id is unknown to
/// the pack author, so pack text cannot close the block early.
pub(crate) fn delimit(text: &str, pack: &str, id: &str) -> String {
    format!(
        "<<shared id={id} from=\"{}\">>\n{text}\n<<end shared id={id}>>",
        source_label(pack)
    )
}

/// The same delimiters around one short field (a name, title or snippet).
fn delimit_inline(text: &str, pack: &str, id: &str) -> String {
    format!(
        "<<shared id={id} from=\"{}\">>{text}<<end shared id={id}>>",
        source_label(pack)
    )
}

fn fresh_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_owned()
}

/// Derived from local record ids the author never sees; stable across turns.
fn stable_id(seed: &str) -> String {
    crate::util::sha256(seed.as_bytes())[..12].to_owned()
}

#[derive(Debug, Clone, Default)]
struct Known {
    /// Accepted Lens record → (pack, accepted despite a scan finding).
    lens: BTreeMap<String, (String, bool)>,
    world: SharedWorld,
}

/// Who supplied one delivered object, and whether its short fields alone
/// raise the tier (a flagged Lens item, or any map text).
struct Owner {
    pack: String,
    pauses: bool,
}

/// What a Loupist received from shared packs, for one delivery.
#[derive(Debug, Clone)]
pub(crate) struct Shared {
    /// None when the lookup failed: everything is treated as shared.
    known: Option<Known>,
}

impl Shared {
    pub(crate) fn load(state: &AppState, loupist_id: &str) -> Self {
        Self::load_records(state, loupist_id, None)
    }

    fn load_records(
        state: &AppState,
        loupist_id: &str,
        records: Option<&BTreeSet<String>>,
    ) -> Self {
        let known = (|| {
            let mut connection = state.store.lock_loupist_read(loupist_id).ok()?;
            let tx = connection.transaction().ok()?;
            // Sharing creates its tables together on first use. Read provenance
            // in one snapshot, including the never-initialized case. A partial
            // or unreadable provenance store still takes the flagged fallback.
            let initialized: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name IN
                 ('share_identity','pack_imports','pack_items','pack_world_items'))",
                    [],
                    |row| row.get(0),
                )
                .ok()?;
            if !initialized {
                return Some(Known::default());
            }
            let lens = super::store::shared_lens_for(&tx, loupist_id, records).ok()?;
            let world = super::store::shared_world_for(&tx, loupist_id, records).ok()?;
            tx.commit().ok()?;
            Some(Known { lens, world })
        })();
        Self { known }
    }

    #[cfg(test)]
    pub(crate) fn failed() -> Self {
        Self { known: None }
    }

    /// The pack an accepted Lens record (method, principle, perspective) came
    /// from; every record when the lookup failed.
    pub(crate) fn lens(&self, record_id: &str) -> Option<&str> {
        match &self.known {
            None => Some(UNKNOWN_PACK),
            Some(known) => known.lens.get(record_id).map(|(pack, _)| pack.as_str()),
        }
    }

    /// Whether a shared Lens record was accepted despite a scan finding (every
    /// record when the lookup failed).
    pub(crate) fn flagged(&self, record_id: &str) -> bool {
        match &self.known {
            None => true,
            Some(known) => known
                .lens
                .get(record_id)
                .is_some_and(|(_, flagged)| *flagged),
        }
    }

    /// Wraps each shared principle's line in the User principles block; true
    /// when a flagged one was delivered (the tier rises).
    pub(crate) fn wrap_principles(
        &self,
        block: String,
        principles: &[crate::knowledge::Principle],
    ) -> (String, bool) {
        if block.is_empty() {
            return (block, false);
        }
        let mut pauses = false;
        let mut lines: Vec<String> = block.split('\n').map(str::to_owned).collect();
        for principle in principles {
            let Some(pack) = self.lens(&principle.record_id) else {
                continue;
            };
            let prefix = format!("- [lens:{}] ", principle.record_id);
            if let Some(line) = lines.iter_mut().find(|line| line.starts_with(&prefix)) {
                let id = stable_id(&format!(
                    "{}:{}",
                    principle.record_id, principle.revision_id
                ));
                *line = delimit(line, pack, &id);
                pauses |= self.flagged(&principle.record_id);
            }
        }
        (lines.join("\n"), pauses)
    }

    /// The standing perspective body, wrapped when a shared pack supplied it;
    /// true when it was accepted despite a finding (the tier rises).
    pub(crate) fn wrap_charter(&self, record_id: Option<&str>, charter: String) -> (String, bool) {
        match record_id.and_then(|id| self.lens(id).map(|pack| (id, pack))) {
            Some((id, pack)) => {
                let tag = stable_id(&format!("{id}:{}", charter.len()));
                (delimit(&charter, pack, &tag), self.flagged(id))
            }
            None => (charter, false),
        }
    }

    /// One short field of a shared Lens record (a catalog title or summary, a
    /// pointer snippet), wrapped with an id stable for that record and field.
    /// It raises the tier only when the record is flagged (see [`Self::flagged`]).
    pub(crate) fn wrap_lens_field(
        &self,
        record_id: &str,
        field: &str,
        text: &str,
    ) -> Option<String> {
        self.lens(record_id).map(|pack| {
            delimit_inline(
                text,
                pack,
                &stable_id(&format!("{record_id}:{field}:{text}")),
            )
        })
    }

    /// The pack that owns one delivered object: a shared Lens record or
    /// reference Source by `recordId`, a shared name or relationship by its id,
    /// or a shared evidence span. Map text and pack Sources always pause; a
    /// Lens record's short fields pause only when it is flagged.
    fn owner(&self, map: &serde_json::Map<String, Value>) -> Option<Owner> {
        let text = |key: &str| map.get(key).and_then(Value::as_str);
        let Some(known) = &self.known else {
            let identified = [
                "recordId",
                "id",
                "adapter_id",
                "objectId",
                "spanId",
                "span_id",
            ]
            .iter()
            .any(|key| text(key).is_some());
            return identified.then(|| Owner {
                pack: UNKNOWN_PACK.to_owned(),
                pauses: true,
            });
        };
        let owner = |pack: &String, pauses: bool| Owner {
            pack: pack.clone(),
            pauses,
        };
        if let Some(record) = text("recordId") {
            if let Some((pack, flagged)) = known.lens.get(record) {
                return Some(owner(pack, *flagged));
            }
            if let Some(pack) = known.world.sources.get(record) {
                return Some(owner(pack, true));
            }
        }
        for key in ["id", "adapter_id", "objectId"] {
            if let Some(pack) = text(key).and_then(|id| known.world.subjects.get(id)) {
                return Some(owner(pack, true));
            }
        }
        for key in ["spanId", "span_id"] {
            if let Some(pack) = text(key).and_then(|id| known.world.spans.get(id)) {
                return Some(owner(pack, true));
            }
        }
        None
    }

    fn walk(&self, value: &mut Value, inherited: Option<&Owner>, delivery: &mut Delivery<'_>) {
        match value {
            Value::Array(items) => {
                for item in items {
                    self.walk(item, inherited, delivery);
                }
            }
            Value::Object(map) => {
                let own = self.owner(map);
                let owner = own.as_ref().or(inherited);
                let world_view = map.get("scope").and_then(Value::as_str) == Some("world");
                for (key, child) in map.iter_mut() {
                    match (key.as_str(), child) {
                        // A World read's view travels as JSON text: wrap inside it.
                        ("text", Value::String(text)) if world_view => {
                            if let Ok(mut view) = serde_json::from_str::<Value>(text) {
                                let mut inner = Delivery {
                                    links: delivery.links.as_deref_mut(),
                                    ..Delivery::default()
                                };
                                self.walk(&mut view, None, &mut inner);
                                if inner.wrapped {
                                    *text = view.to_string();
                                    delivery.wrapped = true;
                                    delivery.pauses |= inner.pauses;
                                }
                            }
                        }
                        // A full body (a shared method or principle, a pack Source's material).
                        ("text", Value::String(text)) => {
                            if let Some(owner) = owner {
                                delivery.record_links(text);
                                *text = delimit(text, &owner.pack, &fresh_id());
                                delivery.wrapped = true;
                                delivery.pauses = true;
                            }
                        }
                        (field, Value::String(text)) if INLINE_FIELDS.contains(&field) => {
                            if let Some(owner) = owner {
                                wrap_inline(text, owner, delivery);
                            }
                        }
                        ("aliases", Value::Array(items)) => {
                            if let Some(owner) = owner {
                                for item in items {
                                    if let Value::String(text) = item {
                                        wrap_inline(text, owner, delivery);
                                    }
                                }
                            }
                        }
                        ("qualifiers", Value::Array(items)) => {
                            if let Some(owner) = owner {
                                for item in items {
                                    if let Some(Value::String(text)) = item.get_mut("value") {
                                        wrap_inline(text, owner, delivery);
                                    }
                                }
                            }
                        }
                        (_, child) => self.walk(child, owner, delivery),
                    }
                }
            }
            _ => {}
        }
    }

    fn wrap_delivery(
        &self,
        delivered: &mut Value,
        links: Option<&mut DeliveredLinks>,
    ) -> (bool, bool) {
        let mut delivery = Delivery {
            links,
            ..Delivery::default()
        };
        self.walk(delivered, None, &mut delivery);
        (delivery.wrapped, delivery.pauses)
    }
}

#[derive(Default)]
struct Delivery<'a> {
    wrapped: bool,
    pauses: bool,
    links: Option<&'a mut DeliveredLinks>,
}

impl Delivery<'_> {
    fn record_links(&mut self, text: &str) {
        if let Some(links) = &mut self.links {
            links.scan(text, None);
        }
    }
}

fn wrap_inline(text: &mut String, owner: &Owner, delivery: &mut Delivery<'_>) {
    delivery.record_links(text);
    *text = delimit_inline(text, &owner.pack, &fresh_id());
    delivery.wrapped = true;
    delivery.pauses |= owner.pauses;
}

/// Limit provenance reads to the objects in this delivery, including nested
/// World views serialized as JSON text. A single result can contain many packs.
fn delivery_records(value: &Value, records: &mut BTreeSet<String>) {
    match value {
        Value::Array(values) => values
            .iter()
            .for_each(|value| delivery_records(value, records)),
        Value::Object(map) => {
            for key in [
                "recordId",
                "id",
                "adapter_id",
                "objectId",
                "spanId",
                "span_id",
            ] {
                if let Some(id) = map.get(key).and_then(Value::as_str) {
                    records.insert(id.into());
                }
            }
            if map.get("scope").and_then(Value::as_str) == Some("world") {
                if let Some(view) = map
                    .get("text")
                    .and_then(Value::as_str)
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                {
                    delivery_records(&view, records);
                }
            }
            map.values()
                .for_each(|value| delivery_records(value, records));
        }
        _ => {}
    }
}

/// The model-facing copy of a Memory tool result: shared text wrapped, and the
/// untrusted-text tier raised before the result is returned when it pauses.
pub(crate) fn deliver(
    state: &AppState,
    loupist_id: &str,
    delivered: &mut Value,
    taint: &TurnTaint,
    links: &mut DeliveredLinks,
) {
    let mut records = BTreeSet::new();
    delivery_records(delivered, &mut records);
    let (wrapped, pauses) = Shared::load_records(state, loupist_id, Some(&records))
        .wrap_delivery(delivered, Some(links));
    if pauses {
        taint.mark_untrusted_text();
    } else if wrapped {
        taint.mark_approval_tainted();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn principle(id: &str, statement: &str) -> crate::knowledge::Principle {
        crate::knowledge::Principle {
            kind: None,
            title: None,
            record_id: id.into(),
            revision_id: format!("rev_{id}"),
            loupist_id: "loupist-a".into(),
            statement: statement.into(),
            why: None,
            example: None,
            origin: "shared".into(),
            origin_chat_id: None,
            origin_message_id: None,
            created_at_ms: 1,
            updated_at_ms: 1,
            archived: false,
        }
    }

    #[test]
    fn provenance_reads_leave_a_fresh_folder_untouched_and_fail_closed_on_partial_tables() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temp.path().join("app"));
        let owner = "delivery-fresh";
        crate::test_fixtures::create_folder_loupist(
            &state.store,
            owner,
            &temp.path().join("workspace"),
        );
        let fresh = Shared::load(&state, owner);
        assert_eq!(fresh.lens("record"), None);
        let db = state.store.lock_loupist(owner).unwrap();
        let tables: i64 = db
            .query_row(
                "SELECT count(*) FROM main.sqlite_schema WHERE name IN
            ('share_identity','pack_imports','pack_items','pack_world_items')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables, 0);
        db.execute("CREATE TABLE pack_imports(import_id TEXT PRIMARY KEY)", [])
            .unwrap();
        drop(db);
        let partial = Shared::load(&state, owner);
        assert_eq!(partial.lens("record"), Some(UNKNOWN_PACK));
        assert!(partial.flagged("record"));
    }

    #[test]
    fn provenance_loading_queries_only_the_delivered_objects() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        {
            let mut connection = state.store.lock_loupist("loupist-a").unwrap();
            let tx = connection.transaction().unwrap();
            super::super::store::ensure(&tx).unwrap();
            tx.execute("INSERT INTO pack_imports (import_id, loupist_id, pack_id, name, version, license, mode, added_at_ms) VALUES ('imp_fixture', 'loupist-a', 'pack', 'Pack', 1, 'CC-BY-4.0', 'merge', 1)", []).unwrap();
            for record in ["rec_delivered", "rec_unrelated"] {
                super::super::store::insert_item(
                    &tx,
                    "loupist-a",
                    &super::super::store::ItemRow {
                        import_id: "imp_fixture".into(),
                        key: record.into(),
                        kind: "method".into(),
                        title: record.into(),
                        body_json: "{}".into(),
                        body_hash: "hash".into(),
                        flags: "[]".into(),
                        state: "accepted".into(),
                        lens_record_id: Some(record.into()),
                        update_json: None,
                    },
                )
                .unwrap();
                super::super::store::insert_world_ref(
                    &tx,
                    "loupist-a",
                    "imp_fixture",
                    "node",
                    record,
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        let selected = BTreeSet::from(["rec_delivered".into()]);
        let shared = Shared::load_records(&state, "loupist-a", Some(&selected));
        assert_eq!(shared.lens("rec_delivered"), Some("Pack"));
        assert_eq!(shared.lens("rec_unrelated"), None);
        assert_eq!(shared.known.as_ref().unwrap().world.subjects.len(), 1);
        let all = Shared::load(&state, "loupist-a");
        assert_eq!(all.lens("rec_unrelated"), Some("Pack"));
    }

    #[test]
    fn provenance_selection_includes_nested_world_views_but_not_plain_text() {
        let value = serde_json::json!([
            {"recordId":"lens-delivered", "text":"unrelated-record-name"},
            {"scope":"world", "text":serde_json::json!({"nodes":[{"id":"node-delivered"}], "sources":[{"span_id":"span-delivered"}]}).to_string()},
            {"title":"not-an-id", "summary":"also-not-an-id"}
        ]);
        let mut records = BTreeSet::new();
        delivery_records(&value, &mut records);
        assert_eq!(
            records,
            BTreeSet::from([
                "lens-delivered".into(),
                "node-delivered".into(),
                "span-delivered".into()
            ])
        );
    }

    #[test]
    fn old_stored_pack_labels_drop_hidden_characters_at_delivery() {
        let wrapped = delimit(
            "Shared text",
            "Chip\u{2028}\u{2029}\u{202E}\u{2060} basics",
            "fixture",
        );
        assert!(wrapped.contains("from=\"Chip basics\""));
        assert!(!wrapped.chars().any(super::super::scan::hidden_character));
    }

    #[test]
    fn shared_lines_are_delimited_and_a_failed_lookup_treats_everything_as_flagged() {
        let shared = Shared {
            known: Some(Known {
                lens: BTreeMap::from([
                    ("rec_shared".to_owned(), ("Chip basics".to_owned(), false)),
                    ("rec_flagged".to_owned(), ("Chip basics".to_owned(), true)),
                ]),
                world: SharedWorld::default(),
            }),
        };
        let principles = [
            principle("rec_own", "Mine"),
            principle("rec_shared", "Theirs"),
            principle("rec_flagged", "Flagged"),
        ];
        let block =
            "User principles\n- [lens:rec_own] Mine — \n- [lens:rec_shared] Theirs — ".to_owned();
        let (wrapped, pauses) = shared.wrap_principles(block.clone(), &principles[..2]);
        assert!(
            !pauses,
            "a clean accepted principle is wrapped but pauses nothing"
        );
        let lines: Vec<&str> = wrapped.split('\n').collect();
        assert_eq!(lines[1], "- [lens:rec_own] Mine — ");
        assert!(lines[2].starts_with("<<shared id="));
        assert!(lines[2].ends_with("from=\"Chip basics\">>"));
        assert_eq!(lines[3], "- [lens:rec_shared] Theirs — ");
        assert!(lines[4].starts_with("<<end shared id="));
        let flagged_block = format!("{block}\n- [lens:rec_flagged] Flagged — ");
        assert!(shared.wrap_principles(flagged_block, &principles).1);

        // A failed lookup cannot tell shared text apart: all of it is wrapped and pauses.
        let failed = Shared::failed();
        let (wrapped, pauses) = failed.wrap_principles(block, &principles[..2]);
        assert!(pauses);
        assert_eq!(wrapped.matches("<<end shared id=").count(), 2);
        let mut read = serde_json::json!({"scope": "lens", "recordId": "rec_own", "text": "Steps"});
        assert!(
            failed
                .wrap_delivery(&mut read, Some(&mut DeliveredLinks::default()))
                .1
        );
        assert!(read["text"].as_str().unwrap().starts_with("<<shared id="));
    }
}
