//! Knowledge 15's frozen addition to the Knowledge 14 World projection.

use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest as _, Sha256};

use super::super::knowledge_13_to_14::{canonical_string, rebuild};
use crate::knowledge::{KnowledgeError, KnowledgeResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Dependency {
    record_id: String,
    revision_digest: String,
    role: Role,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Role {
    MethodologicalSource,
    ComposedLens,
    WorldSource,
    ComposedWorld,
    SourceDerivation,
}

impl Role {
    fn tag(&self) -> &'static str {
        match self {
            Self::MethodologicalSource => "methodological_source",
            Self::ComposedLens => "composed_lens",
            Self::WorldSource => "world_source",
            Self::ComposedWorld => "composed_world",
            Self::SourceDerivation => "source_derivation",
        }
    }
}

struct Head {
    owner: String,
    snapshot_json: String,
    dependency_json: String,
    revision_digest: String,
    at_ms: i64,
    built_at_ms: i64,
}

pub(super) fn complete(
    connection: &Connection,
    world: &str,
    revision: &str,
) -> KnowledgeResult<()> {
    let head = connection
        .query_row(
            "SELECT w.owner_loupist_id, s.snapshot_json, r.dependency_json, r.revision_digest,
                    r.created_at_ms, COALESCE(state.built_at_ms, r.created_at_ms)
             FROM knowledge_records w
             JOIN knowledge_world_snapshots s ON s.record_id = w.record_id
             JOIN knowledge_record_revisions r ON r.record_id = w.record_id AND r.revision_id = s.revision_id
             LEFT JOIN knowledge_world_tables_state state ON state.world_record_id = w.record_id
                AND state.revision_id = r.revision_id
             WHERE w.record_id = ?1 AND s.revision_id = ?2 AND s.snapshot_json = r.payload_json COLLATE BINARY
                AND s.revision_digest = r.revision_digest",
            params![world, revision],
            |row| Ok(Head {
                owner: row.get(0)?, snapshot_json: row.get(1)?, dependency_json: row.get(2)?,
                revision_digest: row.get(3)?, at_ms: row.get(4)?, built_at_ms: row.get(5)?,
            }),
        )
        .optional()?
        .ok_or(KnowledgeError::NotFound)?;

    let snapshot: Value = serde_json::from_str(&head.snapshot_json)?;
    let dependencies: Vec<Dependency> = serde_json::from_str(&head.dependency_json)?;
    // The frozen Knowledge 14 builder validates the shape and writes the
    // original node, claim, evidence and endpoint rows and their counts.
    rebuild(
        connection,
        world,
        &head.owner,
        revision,
        &snapshot,
        head.built_at_ms,
    )?;

    let mut projection = Projection {
        connection,
        world,
        sum: [0; 32],
    };
    projection.write(&snapshot, &dependencies)?;

    let digest = hex::encode(projection.sum);
    connection.execute(
        "UPDATE knowledge_world_tables_state SET projection = 2, seq = 1, content_digest = ?2
         WHERE world_record_id = ?1",
        params![world, digest],
    )?;
    connection.execute(
        "INSERT INTO knowledge_world_revisions (
            world_record_id, seq, revision_id, revision_digest, content_digest, at_ms, origin, counts_json
         ) SELECT world_record_id, 1, revision_id, ?2, ?3, ?4, 'migration', counts_json
           FROM knowledge_world_tables_state WHERE world_record_id = ?1",
        params![world, head.revision_digest, digest, head.at_ms],
    )?;
    connection.execute(
        "UPDATE knowledge_world_checkpoints SET counts_json = (
            SELECT counts_json FROM knowledge_world_tables_state WHERE world_record_id = ?1
         ) WHERE world_record_id = ?1 AND seq = 1",
        [world],
    )?;
    Ok(())
}

struct Projection<'a> {
    connection: &'a Connection,
    world: &'a str,
    sum: [u8; 32],
}

impl Projection<'_> {
    fn add(&mut self, kind: &str, id: &str, image: &str) {
        let mut hash = Sha256::new();
        hash.update(kind);
        hash.update([0]);
        hash.update(id);
        hash.update([0]);
        hash.update(image);
        let mut carry = 0u16;
        for (sum, byte) in self.sum.iter_mut().zip(hash.finalize()).rev() {
            carry += u16::from(*sum) + u16::from(byte);
            *sum = carry as u8;
            carry >>= 8;
        }
    }

    fn witness(&self, kind: &str, id: &str, value: &Value) -> KnowledgeResult<()> {
        if let Some(span) = value.as_str() {
            self.connection.prepare_cached(
                "INSERT OR IGNORE INTO knowledge_world_witnesses (world_record_id, owner_kind, owner_id, span_id)
                 VALUES (?1, ?2, ?3, ?4)",
            )?.execute(params![self.world, kind, id, span])?;
        }
        Ok(())
    }

    fn write(&mut self, snapshot: &Value, dependencies: &[Dependency]) -> KnowledgeResult<()> {
        for node in items(&snapshot["nodes"]) {
            self.add("node", text(&node["id"])?, &canonical_string(node));
        }
        for claim in items(&snapshot["claims"]) {
            let id = text(&claim["id"])?;
            self.add("claim", id, &canonical_string(claim));
            for key in ["superseded_by_span", "reopened_by_span"] {
                if let Some(qualifier) = items(&claim["qualifiers"]).find(|item| item["key"] == key)
                {
                    self.witness("claim_end", id, &qualifier["value"])?;
                }
            }
        }

        let temporal = &snapshot["temporal"];
        if let Some(assertions) = temporal["assertions"].as_object() {
            for (id, assertion) in assertions {
                let image = canonical_string(assertion);
                let changed = self.connection.prepare_cached(
                    "UPDATE knowledge_world_claims SET assertion_json = ?3 WHERE world_record_id = ?1 AND claim_id = ?2",
                )?.execute(params![self.world, id, image])?;
                if changed == 0 {
                    return Err(KnowledgeError::Invalid("world assertion has no claim"));
                }
                self.add("assertion", id, &image);
                for span in [
                    &assertion["witness"]["span"],
                    &assertion["stated"]["witness"]["span"],
                    &assertion["reopened"]["bySpan"],
                ] {
                    self.witness("assertion", id, span)?;
                }
            }
        }
        for annotation in items(&snapshot["annotations"]) {
            let id = text(&annotation["topicId"])?;
            let image = canonical_string(annotation);
            self.connection.prepare_cached(
                "INSERT INTO knowledge_world_annotations (world_record_id, topic_id, body_json) VALUES (?1, ?2, ?3)",
            )?.execute(params![self.world, id, image])?;
            self.add("annotation", id, &image);
            for span in items(&annotation["sourceSpanIds"]) {
                self.witness("annotation", id, span)?;
            }
        }

        let mut pairs = BTreeMap::<_, Vec<String>>::new();
        for (ordinal, link) in items(&temporal["links"]).enumerate() {
            let ordinal = i64::try_from(ordinal)
                .map_err(|_| KnowledgeError::Invalid("world link ordinal is invalid"))?;
            let left = text(&link["left"])?;
            let right = text(&link["right"])?;
            let image = canonical_string(link);
            self.connection.prepare_cached(
                "INSERT INTO knowledge_world_links (world_record_id, ordinal, left_claim_id, right_claim_id, body_json)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?.execute(params![self.world, ordinal, left, right, image])?;
            let pair = format!("{}:{}", left.replace(':', "%3A"), right.replace(':', "%3A"));
            pairs.entry(pair).or_default().push(image);
            let id = ordinal.to_string();
            for witness in [&link["selectedBy"], &link["sameAssertionBy"]]
                .into_iter()
                .chain(items(&link["reaffirmedBy"]))
            {
                self.witness("link", &id, &witness["span"])?;
            }
        }
        for (pair, images) in pairs {
            self.add("links", &pair, &format!("[{}]", images.join(",")));
        }
        for dependency in dependencies {
            let role = dependency.role.tag();
            self.connection.prepare_cached(
                "INSERT INTO knowledge_world_dependencies (world_record_id, record_id, role, revision_digest)
                 VALUES (?1, ?2, ?3, ?4)",
            )?.execute(params![self.world, dependency.record_id, role, dependency.revision_digest])?;
            self.add(
                "dependency",
                &format!("{}:{role}", dependency.record_id),
                &dependency.revision_digest,
            );
        }
        Ok(())
    }
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn text(value: &Value) -> KnowledgeResult<&str> {
    value
        .as_str()
        .ok_or(KnowledgeError::Invalid("world object key is invalid"))
}
