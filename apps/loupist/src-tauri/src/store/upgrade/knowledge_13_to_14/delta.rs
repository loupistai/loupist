//! Live delta path using the v1 row encoding. The frozen ladder uses its own
//! full projector and has no dependency on the live comparison or counts.

use super::*;

type Body<'a> = (&'a str, &'a Value);

fn by_id<'a>(snapshot: &'a Value, key: &str) -> KnowledgeResult<Vec<Body<'a>>> {
    let mut bodies = items(snapshot, key)?
        .iter()
        .map(|body| {
            let id = body
                .get("id")
                .and_then(Value::as_str)
                .ok_or(KnowledgeError::Invalid("World object has no id"))?;
            Ok((id, body))
        })
        .collect::<KnowledgeResult<Vec<_>>>()?;
    // Live seals already order both arrays. A retained legacy head can carry
    // the same identified objects in arbitrary order.
    if !bodies.is_sorted_by_key(|(id, _)| *id) {
        bodies.sort_unstable_by_key(|(id, _)| *id);
    }
    if bodies.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return Err(KnowledgeError::Invalid("World object id is duplicated"));
    }
    Ok(bodies)
}

struct BodyChanges<'a> {
    removed: Vec<&'a str>,
    written: Vec<Body<'a>>,
}

fn changed_bodies<'a>(previous: &[Body<'a>], next: &[Body<'a>]) -> BodyChanges<'a> {
    let mut removed = Vec::new();
    let mut written = Vec::new();
    let mut previous = previous.iter().copied().peekable();
    for &(id, body) in next {
        while let Some((old_id, _)) = previous.next_if(|(old_id, _)| *old_id < id) {
            removed.push(old_id);
        }
        let old = previous.next_if(|(old_id, _)| *old_id == id);
        if !old.is_some_and(|(_, old)| same_body(old, body)) {
            written.push((id, body));
        }
    }
    removed.extend(previous.map(|(id, _)| id));
    BodyChanges { removed, written }
}

// Equal values produce equal v1 canonical text. Preserve floating-point
// signed zero, which normal structural equality treats as equal.
fn same_body(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_body(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|((a_key, a), (b_key, b))| a_key == b_key && same_body(a, b))
        }
        (Value::Number(a), Value::Number(b)) if a.is_f64() && b.is_f64() => {
            a.as_f64().map(f64::to_bits) == b.as_f64().map(f64::to_bits)
        }
        (a, b) => a == b,
    }
}

#[derive(Default)]
struct Changes<'a> {
    removed_nodes: Vec<&'a str>,
    written_nodes: Vec<(&'a str, NodeRow)>,
    removed_claims: Vec<&'a str>,
    written_claims: Vec<(&'a str, ClaimRow)>,
}

impl Changes<'_> {
    fn rows(&self) -> Delta<'_> {
        Delta {
            removed_nodes: self.removed_nodes.clone(),
            written_nodes: self
                .written_nodes
                .iter()
                .map(|(id, row)| (*id, row))
                .collect(),
            removed_claims: self.removed_claims.clone(),
            written_claims: self
                .written_claims
                .iter()
                .map(|(id, row)| (*id, row))
                .collect(),
        }
    }
}

fn plan<'a>(previous: &'a Value, next: &'a Value) -> KnowledgeResult<Changes<'a>> {
    format::WorldEnvelope::deserialize(next)?;
    let old_nodes = by_id(previous, "nodes")?;
    let new_nodes = by_id(next, "nodes")?;
    let old_claims = by_id(previous, "claims")?;
    let new_claims = by_id(next, "claims")?;
    let nodes = changed_bodies(&old_nodes, &new_nodes);
    let claims = changed_bodies(&old_claims, &new_claims);
    let has_node = |id: &str| {
        new_nodes
            .binary_search_by(|(node_id, _)| node_id.cmp(&id))
            .is_ok()
    };

    if !nodes.removed.is_empty() {
        for (_, claim) in &new_claims {
            if items(claim, "endpoints")?.iter().any(|end| {
                end.get("nodeId")
                    .and_then(Value::as_str)
                    .is_none_or(|node| !has_node(node))
            }) {
                return Err(KnowledgeError::Invalid("claim endpoint is unknown"));
            }
        }
    }

    Ok(Changes {
        removed_nodes: nodes.removed,
        written_nodes: nodes
            .written
            .into_iter()
            .map(|(id, node)| Ok((id, project_node(node)?.1)))
            .collect::<KnowledgeResult<_>>()?,
        removed_claims: claims.removed,
        written_claims: claims
            .written
            .into_iter()
            .map(|(id, claim)| Ok((id, project_claim(claim, has_node)?.1)))
            .collect::<KnowledgeResult<_>>()?,
    })
}

fn write(
    connection: &Connection,
    world: &str,
    loupist: &str,
    revision: &str,
    at_ms: i64,
    changes: &Changes<'_>,
) -> KnowledgeResult<()> {
    write_delta(connection, world, loupist, &changes.rows())?;
    let count = |table| -> rusqlite::Result<i64> {
        connection
            .prepare_cached(&format!(
                "SELECT count(*) FROM {table} WHERE world_record_id = ?1"
            ))?
            .query_row([world], |row| row.get(0))
    };
    let counts = serde_json::json!({
        "claims": count("knowledge_world_claims")?,
        "endpoints": count("knowledge_world_claim_endpoints")?,
        "evidence": count("knowledge_world_claim_evidence")?,
        "nodes": count("knowledge_world_nodes")?,
    });
    store_stamp(connection, world, revision, &counts, at_ms)
}

/// Move a projection whose previous head was checked by the caller.
pub(crate) fn apply(
    connection: &Connection,
    world: &str,
    loupist: &str,
    previous: &Value,
    revision: &str,
    next: &Value,
    at_ms: i64,
) -> KnowledgeResult<()> {
    write(
        connection,
        world,
        loupist,
        revision,
        at_ms,
        &plan(previous, next)?,
    )
}

#[cfg(test)]
pub(crate) fn timed_apply(
    connection: &Connection,
    world: &str,
    loupist: &str,
    previous: &Value,
    revision: &str,
    next: &Value,
    at_ms: i64,
) -> KnowledgeResult<(f64, f64)> {
    let start = std::time::Instant::now();
    let planned = plan(previous, next)?;
    let plan_ms = start.elapsed().as_secs_f64() * 1_000.0;
    let start = std::time::Instant::now();
    write(connection, world, loupist, revision, at_ms, &planned)?;
    Ok((plan_ms, start.elapsed().as_secs_f64() * 1_000.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upgraded_k13(body: &str) -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(super::super::super::BASELINE_FIXTURE)
            .unwrap();
        super::super::super::upgrade_ladders_for_test(&mut db, 14, 13);
        db.execute_batch(
            "INSERT INTO knowledge_records VALUES ('world','world','owner','World',1);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO knowledge_record_revisions VALUES ('head','world','digest',?1,'[]',1)",
            [body],
        )
        .unwrap();
        db.execute(
            "INSERT INTO knowledge_record_heads VALUES ('world','head')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO knowledge_world_snapshots VALUES ('snapshot','world','head','digest',?1,1)",
            [body],
        ).unwrap();
        super::super::super::upgrade_ladders_for_test(&mut db, 14, 14);
        db
    }

    #[test]
    fn frozen_k14_projection_is_independent_of_a_live_delta_rule() {
        let before = serde_json::json!({"nodes":[],"claims":[],"annotations":[]});
        let node = r#"{"aliases":[],"description":"","id":"n1","kind":"Organization","name":"삼한","properties":{},"sourceRole":"subject"}"#;
        let body = format!(r#"{{"nodes":[{node}],"claims":[],"annotations":[]}}"#);
        let next = serde_json::from_str(&body).unwrap();
        let projected = |db: &Connection| -> (String, String) {
            db.query_row(
                "SELECT name,body_json FROM knowledge_world_nodes",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
        };

        let live = upgraded_k13(&body);
        let mut experimental = plan(&before, &next).unwrap();
        experimental.written_nodes[0].1.name = "Alternate live rule".into();
        write(&live, "world", "owner", "head", 1, &experimental).unwrap();
        assert_eq!(
            projected(&live),
            ("Alternate live rule".into(), node.to_owned())
        );

        let frozen = upgraded_k13(&body);
        let fresh_store = crate::store::SqliteStore::open_in_memory().unwrap();
        let fresh = fresh_store.lock().unwrap();
        rebuild(&fresh, "world", "owner", "head", &next, 1).unwrap();
        assert_eq!(projected(&frozen), ("삼한".into(), node.to_owned()));
        assert_eq!(projected(&frozen), projected(&fresh));
    }
}
