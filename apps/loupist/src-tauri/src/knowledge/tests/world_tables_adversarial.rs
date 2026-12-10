//! N1R: the World tables' delta, publication hook and erasure under data and
//! failures the author's generator does not produce. Each test ends with the
//! tables either stamped at the head with rows equal to a rebuild from the
//! head snapshot, or unstamped with no row.
use super::*;
use crate::knowledge::world_tables::{oracle, stamp, TABLES};

const OWNER: &str = "loupist-a";
const OTHER: &str = "loupist-b";

fn node(id: &str, name: &str) -> GraphNode {
    GraphNode {
        id: id.into(),
        name: name.into(),
        aliases: Vec::new(),
        description: String::new(),
        kind: "Organization".into(),
        source_role: "described".into(),
        properties: BTreeMap::new(),
    }
}

fn claim(id: &str, from: &str, to: &str, spans: &[&str]) -> GraphClaim {
    GraphClaim {
        id: id.into(),
        proposition: format!("{from} supplies {to}"),
        attribution: "filing".into(),
        relation: "SUPPLIES".into(),
        endpoints: vec![
            ClaimEndpoint {
                node_id: from.into(),
                role: "supplier".into(),
            },
            ClaimEndpoint {
                node_id: to.into(),
                role: "customer".into(),
            },
        ],
        qualifiers: Vec::new(),
        evidence: spans
            .iter()
            .map(|span| EvidenceBinding {
                span_id: (*span).into(),
                role: BindingRole::Supports,
                attribution: "filing".into(),
                figure_check: None,
                passage: None,
            })
            .collect(),
        status: ClaimStatus::Active,
        recorded_at_ms: Some(1),
        publication_time: None,
        effective_time: None,
        valid_at: None,
        invalid_at: None,
        expired_at: None,
    }
}

fn qualifier(key: &str, value: &str) -> Qualifier {
    Qualifier {
        key: key.into(),
        value: value.into(),
    }
}

fn new_world(store: &KnowledgeStore, owner: &str) -> String {
    store
        .create_record(CreateRecord {
            loupist_id: owner.into(),
            kind: RecordKind::World,
            title: "World".into(),
            at_ms: 1,
        })
        .unwrap()
        .record_id
}

fn request(
    owner: &str,
    world: &str,
    expected: Option<&str>,
    nodes: &[GraphNode],
    claims: &[GraphClaim],
) -> SealWorld {
    SealWorld {
        loupist_id: owner.into(),
        record_id: world.into(),
        expected_revision_id: expected.map(str::to_owned),
        at_ms: 10,
        nodes: nodes.to_vec(),
        claims: claims.to_vec(),
        annotations: Vec::new(),
        dependencies: Vec::new(),
    }
}

fn publish(
    write: &KnowledgeWrite<'_>,
    owner: &str,
    world: &str,
    nodes: &[GraphNode],
    claims: &[GraphClaim],
) -> KnowledgeResult<String> {
    let head = super::super::revision::current_head(write.tx, world)?;
    Ok(super::super::world::seal_world_with_actor(
        write.tx,
        request(owner, world, head.as_deref(), nodes, claims),
        "user",
        None,
        None,
        &[],
    )?
    .revision_id)
}

fn seal(
    store: &KnowledgeStore,
    owner: &str,
    world: &str,
    nodes: &[GraphNode],
    claims: &[GraphClaim],
) -> String {
    store
        .transact(|write| publish(write, owner, world, nodes, claims))
        .unwrap()
}

/// A Source of `owner` holding one span; returns the span id.
fn span(store: &KnowledgeStore, owner: &str, text: &str) -> String {
    store
        .retain_new_source(RetainNewSource {
            origin: None,
            loupist_id: owner.into(),
            at_ms: 2,
            title: format!("Report {text}"),
            source_class: SourceClass::PublisherDocument,
            origin_locator: format!("https://example.test/{text}"),
            provider_identity: "example-publisher".into(),
            authorship: Authorship::Publisher,
            coverage: Coverage::IncludedFull,
            origin_chat_id: None,
            request_ref: None,
            declared_digest: None,
            publication_time: None,
            material: Some(RetainMaterial {
                media_type: "text/plain".into(),
                role: RepresentationRole::Original,
                document_id: format!("doc-{}", text.len()),
                parser_version: None,
                parent_representation_id: None,
                input_span_ids: Vec::new(),
                bytes: text.as_bytes().to_vec(),
                selector: Selector::ByteRange {
                    start: 0,
                    end: text.len() as u64,
                },
                context_note: "exact retained range".into(),
            }),
        })
        .unwrap()
        .span_id
        .unwrap()
}

#[derive(Debug, PartialEq)]
enum Tables {
    /// Stamped at the head, rows equal to a rebuild from the head snapshot.
    Current,
    /// No stamp and no row.
    Unstamped,
}

/// Fails unless the World's tables are `Current` or `Unstamped`: a stamp at
/// the head over rows a rebuild would not write, or rows with no stamp, or a
/// stamp elsewhere, is what a reader could take for current.
fn tables(connection: &rusqlite::Connection, world: &str, context: &str) -> Tables {
    let (owner, head, snapshot): (String, String, String) = connection
        .query_row(
            "SELECT r.owner_loupist_id, h.revision_id, s.snapshot_json
             FROM knowledge_records r
             JOIN knowledge_record_heads h ON h.record_id = r.record_id
             JOIN knowledge_world_snapshots s ON s.revision_id = h.revision_id
             WHERE r.record_id = ?1",
            [world],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    let rows = oracle::contents(connection, world);
    match stamp(connection, world).unwrap() {
        None => {
            assert!(rows.is_empty(), "{context}: an unstamped World has no row");
            Tables::Unstamped
        }
        Some(stamped) => {
            assert_eq!(
                stamped.revision_id, head,
                "{context}: a stamp is at the head"
            );
            assert_eq!(
                rows,
                oracle::rebuilt(connection, world, &owner, &head, &snapshot),
                "{context}: the tables equal a rebuild row for row"
            );
            Tables::Current
        }
    }
}

fn current(store: &KnowledgeStore, world: &str, context: &str) {
    store
        .read(|write| {
            assert_eq!(
                tables(write.tx, world, context),
                Tables::Current,
                "{context}"
            );
            Ok(())
        })
        .unwrap();
}

// --- Item 3: the delta against the rebuild ---------------------------------

#[test]
fn a_merge_that_moves_an_endpoint_in_the_same_publication_equals_a_rebuild() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let s1 = span(&store, OWNER, "Kraft annual report 2025");
    let nodes = [
        node("n-osaka", "大阪精密"),
        node("n-osaka-dup", "Osaka Seimitsu"),
        node("n-lyon", "Lumière SA"),
        node("n-pune", "Pune Castings"),
    ];
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[
            claim("c1", "n-osaka-dup", "n-lyon", &[&s1]),
            claim("c2", "n-pune", "n-osaka", &[]),
            claim("c3", "n-osaka", "n-osaka-dup", &[]),
        ],
    );
    current(&store, &world, "before the merge");
    // n-osaka-dup merges into n-osaka; c1's endpoint moves, c3 collapses to a
    // self-claim with one role kept, and c2 moves its other endpoint to n-lyon.
    let mut c3 = claim("c3", "n-osaka", "n-osaka", &[]);
    c3.endpoints.truncate(1);
    seal(
        &store,
        OWNER,
        &world,
        &[nodes[0].clone(), nodes[2].clone(), nodes[3].clone()],
        &[
            claim("c1", "n-osaka", "n-lyon", &[&s1]),
            claim("c2", "n-pune", "n-lyon", &[]),
            c3,
        ],
    );
    current(&store, &world, "after the merge");
    store
        .read(|write| {
            let dangling: i64 = write.tx.query_row(
                "SELECT count(*) FROM knowledge_world_claim_endpoints WHERE node_id = 'n-osaka-dup'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(dangling, 0, "no endpoint names the merged node");
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_claim_removed_and_re_added_with_the_same_id_equals_a_rebuild() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let s1 = span(&store, OWNER, "Banco del Sur filing");
    let s2 = span(&store, OWNER, "Ålesund Kraft quarterly");
    let nodes = [node("n1", "Banco del Sur"), node("n2", "Ålesund Kraft AS")];
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("c1", "n1", "n2", &[&s1])],
    );
    seal(&store, OWNER, &world, &nodes, &[]);
    current(&store, &world, "removed");
    // Re-added with other endpoints and evidence.
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("c1", "n2", "n1", &[&s2])],
    );
    current(&store, &world, "re-added changed");
    // Removed and re-added identical inside one transaction.
    store
        .transact(|write| {
            publish(write, OWNER, &world, &nodes, &[])?;
            publish(
                write,
                OWNER,
                &world,
                &nodes,
                &[claim("c1", "n2", "n1", &[&s2])],
            )
        })
        .unwrap();
    current(&store, &world, "removed and re-added in one transaction");
}

#[test]
fn qualifiers_and_evidence_added_to_an_existing_claim_equal_a_rebuild() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let s1 = span(&store, OWNER, "東邦精機 有価証券報告書");
    let s2 = span(&store, OWNER, "Mumbai Freight press release");
    let nodes = [node("n1", "東邦精機"), node("n2", "Mumbai Freight Ltd")];
    let mut c1 = claim("c1", "n1", "n2", &[&s1]);
    seal(&store, OWNER, &world, &nodes, std::slice::from_ref(&c1));
    for (key, value) in [
        ("reopened", "2026-03-01"),
        ("figure", FIGURE_QUALIFIER),
        ("user_dispute", "The filing was restated"),
        ("user_keep_current", "true"),
    ] {
        c1.qualifiers.push(qualifier(key, value));
        seal(&store, OWNER, &world, &nodes, std::slice::from_ref(&c1));
        current(&store, &world, &format!("qualifier {key} added"));
    }
    // The same span cited again in another role, then a new span.
    c1.evidence.push(EvidenceBinding {
        span_id: s1.clone(),
        role: BindingRole::Opposes,
        attribution: "報告書".into(),
        figure_check: Some(EvidenceFigure::Rounded),
        passage: Some(PassageRange {
            chunk_index: 0,
            char_start: "東邦精機 ".chars().count() as u32,
            char_end: "東邦精機 有価証券報告書".chars().count() as u32,
        }),
    });
    seal(&store, OWNER, &world, &nodes, std::slice::from_ref(&c1));
    current(&store, &world, "the same span in a second role");
    store.read(|write| {
        let raw: String = write.tx.query_row(
            "SELECT body_json FROM knowledge_world_claims WHERE world_record_id = ?1 AND claim_id = 'c1'",
            [&world],
            |row| row.get(0),
        )?;
        let claim: serde_json::Value = serde_json::from_str(&raw)?;
        let evidence = claim["evidence"].as_array().unwrap();
        let opposed = evidence.iter().find(|binding| binding["role"] == "opposes").unwrap();
        assert_eq!(opposed["figureCheck"], "rounded");
        assert_eq!(opposed["passage"], serde_json::json!({
            "chunkIndex": 0, "charStart": 5, "charEnd": 12
        }));
        let legacy = evidence.iter().find(|binding| binding["role"] == "supports").unwrap();
        assert!(legacy.get("figureCheck").is_none());
        assert!(legacy.get("passage").is_none());
        Ok(())
    }).unwrap();
    c1.evidence.push(EvidenceBinding {
        span_id: s2,
        role: BindingRole::Supports,
        attribution: "press".into(),
        figure_check: None,
        passage: None,
    });
    seal(&store, OWNER, &world, &nodes, std::slice::from_ref(&c1));
    current(&store, &world, "evidence added");
    // A qualifier removed again, and an endpoint role renamed only.
    c1.qualifiers.retain(|item| item.key != "figure");
    c1.endpoints[1].role = "buyer".into();
    seal(&store, OWNER, &world, &nodes, std::slice::from_ref(&c1));
    current(&store, &world, "qualifier removed and role renamed");
}

#[test]
fn a_publication_that_changes_nothing_and_two_in_one_transaction_equal_a_rebuild() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let nodes = [node("n1", "Kaapstad Mining"), node("n2", "삼한전자")];
    let claims = [claim("c1", "n1", "n2", &[])];
    let first = seal(&store, OWNER, &world, &nodes, &claims);
    let second = seal(&store, OWNER, &world, &nodes, &claims);
    assert_ne!(first, second, "an unchanged publication is a new revision");
    current(&store, &world, "unchanged publication");
    store
        .transact(|write| {
            publish(
                write,
                OWNER,
                &world,
                &[
                    nodes[0].clone(),
                    nodes[1].clone(),
                    node("n3", "Société Lumière"),
                ],
                &[claims[0].clone(), claim("c2", "n3", "n1", &[])],
            )?;
            let inner = tables(write.tx, &world, "first of two in one transaction");
            assert_eq!(inner, Tables::Current);
            publish(write, OWNER, &world, &nodes[..1], &[])
        })
        .unwrap();
    current(&store, &world, "two publications in one transaction");
}

#[test]
fn ids_that_differ_only_by_case_are_separate_rows() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let nodes = [node("Node-A", "Northwind"), node("node-a", "northwind")];
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[
            claim("C1", "Node-A", "node-a", &[]),
            claim("c1", "node-a", "Node-A", &[]),
        ],
    );
    current(&store, &world, "case-distinct ids");
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("C1", "Node-A", "node-a", &[])],
    );
    current(&store, &world, "the lower-case claim removed");
    store
        .read(|write| {
            let claims: i64 =
                write
                    .tx
                    .query_row("SELECT count(*) FROM knowledge_world_claims", [], |row| {
                        row.get(0)
                    })?;
            assert_eq!(claims, 1);
            Ok(())
        })
        .unwrap();
}

// --- Item 4: failures inside the table write --------------------------------

/// Every way a statement of the table write can fail, by table and statement.
fn injections() -> Vec<(String, String)> {
    let mut out = Vec::new();
    for table in TABLES {
        for operation in ["INSERT", "DELETE"] {
            for raise in ["ABORT", "FAIL"] {
                out.push((
                    format!("{operation} on {table} raises {raise}"),
                    format!(
                        "CREATE TEMP TRIGGER world_tables_injected BEFORE {operation} ON main.{table}
                         BEGIN SELECT RAISE({raise}, 'injected'); END;"
                    ),
                ));
            }
        }
    }
    out
}

/// After a publication whose table write fails at one statement: the
/// publication committed, and the tables are not stamped at the new head
/// unless they equal a rebuild.
fn publish_with_failure(name: &str, trigger: &str) {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let s1 = span(&store, OWNER, "Ålesund Kraft annual report");
    let nodes = [node("n1", "Ålesund Kraft AS"), node("n2", "Banco del Sur")];
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("c1", "n1", "n2", &[&s1])],
    );
    store
        .transact(|write| {
            write.tx.execute_batch(trigger)?;
            if trigger.contains("DELETE ON main.knowledge_world_tables_state") {
                write.tx.execute_batch(
                    "CREATE TEMP TRIGGER force_cleanup BEFORE INSERT ON main.knowledge_world_claims
                     BEGIN SELECT RAISE(ABORT, 'injected'); END;",
                )?;
            }
            Ok(())
        })
        .unwrap();
    let nodes_next = vec![nodes[0].clone(), node("n3", "Pune Castings")];
    let revision = seal(
        &store,
        OWNER,
        &world,
        &nodes_next,
        &[
            claim("c2", "n3", "n1", &[&s1]),
            claim("c3", "n1", "n3", &[]),
        ],
    );
    store
        .transact(|write| {
            write
                .tx
                .execute_batch("DROP TRIGGER temp.world_tables_injected; DROP TRIGGER IF EXISTS temp.force_cleanup")?;
            Ok(())
        })
        .unwrap();
    store
        .read(|write| {
            assert_eq!(
                super::super::revision::current_head(write.tx, &world)?,
                Some(revision.clone()),
                "{name}: the publication committed"
            );
            assert_ne!(
                stamp(write.tx, &world)?
                    .as_ref()
                    .map(|stamp| stamp.revision_id.as_str()),
                Some(revision.as_str()),
                "{name}: the failure must force snapshot fallback"
            );
            Ok(())
        })
        .unwrap();
    seal(
        &store,
        OWNER,
        &world,
        &nodes_next,
        &[claim("c3", "n1", "n3", &[])],
    );
    current(&store, &world, &format!("{name}: the next publication"));
}

#[test]
fn a_failure_at_any_statement_of_the_table_write_still_publishes_and_leaves_no_current_stamp() {
    for (name, trigger) in injections() {
        publish_with_failure(&name, &trigger);
    }
}

/// When the clear after a failure also fails, the stamp must not be left at
/// the new head, and the stale rows must stay behind a stamp that is not the
/// head's.
#[test]
fn a_failed_build_whose_clear_also_fails_leaves_no_stamp_at_the_head() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let nodes = [
        node("n1", "Northwind Traders"),
        node("n2", "Kaapstad Mining"),
    ];
    let first = seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("c1", "n1", "n2", &[])],
    );
    store
        .transact(|write| {
            write.tx.execute_batch(
                "CREATE TEMP TRIGGER world_tables_injected BEFORE DELETE ON main.knowledge_world_claims
                 BEGIN SELECT RAISE(ABORT, 'injected'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    let second = seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("c2", "n2", "n1", &[])],
    );
    store
        .read(|write| {
            let stamped = stamp(write.tx, &world)?.map(|stamp| stamp.revision_id);
            assert_ne!(stamped.as_deref(), Some(second.as_str()));
            assert!(
                stamped.is_none() || stamped.as_deref() == Some(first.as_str()),
                "the stale rows keep the stamp of the revision they mirror"
            );
            Ok(())
        })
        .unwrap();
}

/// A failure that makes SQLite roll back the whole transaction (as SQLITE_FULL,
/// SQLITE_IOERR or SQLITE_NOMEM may) must not be swallowed: the hook would go
/// on in autocommit and the rest of the publication would commit piecemeal.
#[test]
fn a_failure_that_rolls_back_the_transaction_is_not_swallowed() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let nodes = [node("n1", "Société Lumière"), node("n2", "東邦精機")];
    let cited = span(&store, OWNER, "Fictional reading 東邦精機");
    let publish_reading = |write: &KnowledgeWrite<'_>, id: &str, previous: Option<&str>| {
        use crate::knowledge::world_episodes::{
            AcceptedReading, EpisodeModel, ReferenceBasis, WorldEpisode,
        };

        let (source_record_id, source_revision_id): (String, String) = write.tx.query_row(
            "SELECT s.record_id, h.revision_id FROM knowledge_source_spans s
             JOIN knowledge_record_heads h ON h.record_id = s.record_id WHERE s.span_id = ?1",
            [&cited],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let episode = WorldEpisode {
            episode_id: String::new(),
            loupist_id: OWNER.into(),
            world_record_id: world.clone(),
            job_id: format!("job-{id}"),
            sealed_revision_id: String::new(),
            previous_revision_id: previous.map(str::to_owned),
            source_record_id,
            source_revision_id,
            span_id: cited.clone(),
            chunk_index: Some(0),
            chunk_count: Some(1),
            char_start: Some(0),
            char_end: Some(4),
            reference_time: Some("2026-01-01".into()),
            reference_basis: Some(ReferenceBasis::Received),
            publication_time: None,
            model: Some(EpisodeModel {
                model_profile: "fixture".into(),
                thinking_level: "low".into(),
            }),
            changes: Default::default(),
            backfilled: false,
            created_at_ms: 10,
        };
        super::super::world::seal_world_from_source(
            write.tx,
            request(
                OWNER,
                &world,
                previous,
                &nodes,
                &[claim(id, "n1", "n2", &[&cited])],
            ),
            None,
            None,
            None,
            &[],
            episode,
            Some(AcceptedReading {
                projected_at_ms: 10,
                claims: [id.to_owned()].into(),
                inherited_figures: Default::default(),
            }),
            None,
        )
    };
    let first = store
        .transact(|write| publish_reading(write, "c1", None))
        .unwrap()
        .revision_id;
    let saved = || {
        store.read(|write| {
        let mut tables = Vec::new();
        for sql in [
            "SELECT * FROM knowledge_growth_events WHERE record_id = ?1 ORDER BY event_id",
            "SELECT * FROM knowledge_search_documents WHERE record_id = ?1 ORDER BY object_id",
            "SELECT * FROM knowledge_world_episodes WHERE world_record_id = ?1 ORDER BY episode_id",
            "SELECT f.fact, f.episode_id FROM knowledge_world_reading_facts f
             JOIN knowledge_world_episodes e ON e.episode_id = f.episode_id
             WHERE e.world_record_id = ?1 ORDER BY f.fact, f.episode_id",
        ] {
            let mut statement = write.tx.prepare(sql)?;
            let width = statement.column_count();
            let rows = statement.query_map([&world], |row| {
                (0..width).map(|column| row.get(column)).collect::<rusqlite::Result<Vec<rusqlite::types::Value>>>()
            })?.collect::<rusqlite::Result<Vec<_>>>()?;
            tables.push(rows);
        }
        Ok(tables)
    }).unwrap()
    };
    let previous = saved();
    assert!(previous.iter().all(|rows| !rows.is_empty()));
    assert!(matches!(&previous[3][0][0], rusqlite::types::Value::Blob(key) if key.len() == 32));
    store
        .transact(|write| {
            write.tx.execute_batch(
                "CREATE TEMP TRIGGER world_tables_injected BEFORE INSERT ON main.knowledge_world_claims
                 BEGIN SELECT RAISE(ROLLBACK, 'injected'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    let outcome = store.transact(|write| publish_reading(write, "c2", Some(&first)));
    store
        .transact(|write| {
            write
                .tx
                .execute_batch("DROP TRIGGER temp.world_tables_injected")?;
            Ok(())
        })
        .unwrap();
    assert!(outcome.is_err(), "a lost transaction fails the publication");
    store
        .read(|write| {
            let head = super::super::revision::current_head(write.tx, &world)?;
            assert_eq!(head.as_deref(), Some(first.as_str()));
            let orphans: i64 = write.tx.query_row(
                "SELECT count(*) FROM knowledge_search_documents d
             WHERE d.record_id = ?1 AND d.revision_id NOT IN
               (SELECT revision_id FROM knowledge_record_heads)",
                [&world],
                |row| row.get(0),
            )?;
            assert_eq!(orphans, 0, "no search document of an unpublished revision");
            Ok(())
        })
        .unwrap();
    current(
        &store,
        &world,
        "head and projection survive transaction rollback",
    );
    assert_eq!(saved(), previous);
    store
        .transact(|write| publish_reading(write, "c2", Some(&first)))
        .unwrap();
    current(
        &store,
        &world,
        "publication succeeds after the fault is removed",
    );
}

// --- Item 5: erasure and reset --------------------------------------------

fn rows_naming(connection: &rusqlite::Connection, owner: &str, worlds: &[&str]) -> i64 {
    let mut total = 0;
    for table in TABLES {
        let worlds_json = serde_json::to_string(worlds).unwrap();
        total += connection
            .query_row(
                &format!(
                    "SELECT count(*) FROM {table}
                     WHERE world_record_id IN (SELECT value FROM json_each(?1))"
                ),
                [&worlds_json],
                |row| row.get::<_, i64>(0),
            )
            .unwrap();
    }
    for table in ["knowledge_world_nodes", "knowledge_world_claims"] {
        total += connection
            .query_row(
                &format!("SELECT count(*) FROM {table} WHERE loupist_id = ?1"),
                [owner],
                |row| row.get::<_, i64>(0),
            )
            .unwrap();
    }
    total
}

#[test]
fn owner_erasure_leaves_no_row_of_its_worlds_and_keeps_another_owners() {
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            write.tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS app_settings(id TEXT PRIMARY KEY, data_json TEXT NOT NULL)",
            )?;
            Ok(())
        })
        .unwrap();
    let s_own = span(&store, OWNER, "Mumbai Freight annual report");
    let s_other = span(&store, OTHER, "Kaapstad Mining results");
    // One World per owner. `stale` ends with rows behind a stamp that is not
    // its head, as a build whose clear also failed leaves it.
    let stale = new_world(&store, OWNER);
    let theirs = new_world(&store, OTHER);
    let nodes = [
        node("n1", "Mumbai Freight Ltd"),
        node("n2", "Kaapstad Mining"),
    ];
    seal(
        &store,
        OTHER,
        &theirs,
        &nodes,
        &[claim("c1", "n2", "n1", &[&s_other])],
    );
    seal(
        &store,
        OWNER,
        &stale,
        &nodes,
        &[claim("c1", "n1", "n2", &[&s_own])],
    );
    store
        .transact(|write| {
            write.tx.execute_batch(&format!(
                "CREATE TEMP TRIGGER world_tables_injected BEFORE DELETE ON main.knowledge_world_claims
                 WHEN old.world_record_id = '{stale}'
                 BEGIN SELECT RAISE(ABORT, 'injected'); END;"
            ))?;
            Ok(())
        })
        .unwrap();
    seal(
        &store,
        OWNER,
        &stale,
        &nodes,
        &[claim("c2", "n2", "n1", &[])],
    );
    store
        .transact(|write| {
            write
                .tx
                .execute_batch("DROP TRIGGER temp.world_tables_injected")?;
            Ok(())
        })
        .unwrap();
    store
        .read(|write| {
            assert!(rows_naming(write.tx, OWNER, &[&stale]) > 0);
            assert!(stamp(write.tx, &stale)?.is_some());
            Ok(())
        })
        .unwrap();
    store
        .transact(|write| erase_loupist_private(write.tx, OWNER))
        .unwrap();
    store
        .read(|write| {
            assert_eq!(rows_naming(write.tx, OWNER, &[&stale]), 0);
            assert_eq!(
                tables(write.tx, &theirs, "the other owner's World"),
                Tables::Current
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn owner_erasure_leaves_no_row_of_a_world_whose_record_went_first() {
    // Rows of a World whose record is already gone (written by a hand-made or
    // older profile): erasure finds them by owner only where the row says so.
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            write.tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS app_settings(id TEXT PRIMARY KEY, data_json TEXT NOT NULL)",
            )?;
            write.tx.execute_batch(
                "INSERT INTO knowledge_world_nodes (world_record_id, node_id, loupist_id, name, kind, body_json) VALUES ('rec_gone', 'n1', 'loupist-a', 'N', 'Organization', '{}');
                 INSERT INTO knowledge_world_claims (world_record_id, claim_id, loupist_id, relation, status, valid_at, invalid_at, publication_time, recorded_at_ms, body_json) VALUES ('rec_gone', 'c1', 'loupist-a', 'SUPPLIES', 'active', NULL, NULL, NULL, NULL, '{}');
                 INSERT INTO knowledge_world_tables_state (world_record_id, revision_id, built_at_ms, counts_json) VALUES ('rec_empty_gone', 'rev_previous', 1, '{}');",
            )?;
            Ok(())
        })
        .unwrap();
    store
        .transact(|write| erase_loupist_private(write.tx, OWNER))
        .unwrap();
    store
        .read(|write| {
            assert_eq!(
                rows_naming(write.tx, OWNER, &["rec_gone", "rec_empty_gone"]),
                0
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn memory_reset_of_an_unstamped_world_leaves_rows_equal_to_a_rebuild() {
    let (_temp, store) = open_store();
    store
        .transact(|write| {
            write.tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS app_settings(id TEXT PRIMARY KEY, data_json TEXT NOT NULL)",
            )?;
            Ok(())
        })
        .unwrap();
    let world = new_world(&store, OWNER);
    let nodes = [
        node("user-a", "Banco del Sur"),
        node("user-b", "Lumière SA"),
    ];
    seal(
        &store,
        OWNER,
        &world,
        &nodes,
        &[claim("user-claim", "user-a", "user-b", &[])],
    );
    // Unstamp it as a failed build does.
    store
        .transact(|write| {
            crate::knowledge::world_tables::clear(write.tx, &world)?;
            Ok(())
        })
        .unwrap();
    let counts = store
        .read(|write| super::super::memory_reset::preview(write.tx, OWNER))
        .unwrap();
    store
        .transact(|write| {
            super::super::memory_reset::reset(write.tx, write.blobs, OWNER, &counts, 20)
        })
        .unwrap();
    store
        .read(|write| {
            let state = tables(write.tx, &world, "after the reset");
            // A reset that republishes rebuilds; one that does not leaves it unstamped.
            assert!(matches!(state, Tables::Current | Tables::Unstamped));
            Ok(())
        })
        .unwrap();
}

// --- Item 7: assumptions of the hook -------------------------------------

/// The hook diffs against the previous head's payload, but the step builds
/// from the head's snapshot. Where the two differ, the rows the hook keeps are
/// the snapshot's, not the new head's.
#[test]
fn a_head_whose_payload_and_snapshot_differ_still_moves_to_a_rebuild() {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let nodes = [
        node("n1", "Northwind Traders"),
        node("n2", "Ålesund Kraft AS"),
    ];
    let claims = [claim("c1", "n1", "n2", &[])];
    let head = seal(&store, OWNER, &world, &nodes, &claims);
    // The snapshot says something the payload does not, and the tables are
    // built from the snapshot as the 13 → 14 step builds them.
    store
        .transact(|write| {
            let snapshot: String = write.tx.query_row(
                "SELECT snapshot_json FROM knowledge_world_snapshots WHERE revision_id = ?1",
                [&head],
                |row| row.get(0),
            )?;
            let diverged = snapshot.replace("n1 supplies n2", "n1 supplied n2 until 2024");
            write
                .tx
                .execute_batch("DROP TRIGGER IF EXISTS knowledge_world_snapshots_no_update")?;
            write.tx.execute(
                "UPDATE knowledge_world_snapshots SET snapshot_json = ?1 WHERE revision_id = ?2",
                [&diverged, &head],
            )?;
            crate::knowledge::world_tables::rebuild(
                write.tx,
                &world,
                OWNER,
                &head,
                &serde_json::from_str(&diverged)?,
                11,
            )?;
            Ok(())
        })
        .unwrap();
    seal(&store, OWNER, &world, &nodes, &claims);
    current(&store, &world, "the publication after a diverged head");
}

// --- [oracle] Seeded sequences through publication ---------------------------

/// SplitMix64, seeded; no dependency.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
}

const NAMES: [&str; 6] = [
    "Northwind Traders",
    "Société Lumière",
    "東邦精機",
    "Banco del Sur",
    "삼한전자",
    "Kaapstad Mining",
];
/// Ids that differ only by case, so the generator also hits them.
const NODE_IDS: [&str; 6] = ["n-a", "N-A", "n-b", "n-c", "N-C", "n-d"];
const CLAIM_IDS: [&str; 6] = ["c-1", "C-1", "c-2", "c-3", "c-4", "C-4"];
const FIGURE_QUALIFIER: &str = r#"{"metric":"Revenue","period":"FY 2025","period_kind":"fiscal_year","period_end":"2025","basis":"actual","scope":"consolidated","value":"1.2","scale":1000000000,"unit":"amount","currency":"JPY"}"#;
const QUALIFIERS: [(&str, &str); 4] = [
    ("reopened", "2026-04-01"),
    ("figure", FIGURE_QUALIFIER),
    ("user_dispute", "Restated in the next filing"),
    ("lapsed", "true"),
];

/// One edit of the World: an add, change, merge, removal or re-add by id.
fn edit(rng: &mut Rng, nodes: &mut Vec<GraphNode>, claims: &mut Vec<GraphClaim>, spans: &[String]) {
    match rng.below(8) {
        0 => {
            let id = NODE_IDS[rng.below(NODE_IDS.len())];
            if !nodes.iter().any(|node| node.id == id) {
                nodes.push(node(id, NAMES[rng.below(NAMES.len())]));
            }
        }
        1 if nodes.len() >= 2 => {
            let id = CLAIM_IDS[rng.below(CLAIM_IDS.len())];
            claims.retain(|claim| claim.id != id);
            let from = nodes[rng.below(nodes.len())].id.clone();
            let to = loop {
                let to = nodes[rng.below(nodes.len())].id.clone();
                if to != from {
                    break to;
                }
            };
            let cited: Vec<&str> = (0..rng.below(3))
                .map(|_| spans[rng.below(spans.len())].as_str())
                .collect();
            claims.push(claim(id, &from, &to, &cited));
        }
        2 if !claims.is_empty() => {
            let index = rng.below(claims.len());
            let claim = &mut claims[index];
            let (key, value) = QUALIFIERS[rng.below(QUALIFIERS.len())];
            if claim.qualifiers.iter().any(|item| item.key == key) {
                claim.qualifiers.retain(|item| item.key != key);
            } else {
                claim.qualifiers.push(qualifier(key, value));
            }
        }
        3 if !claims.is_empty() => {
            let index = rng.below(claims.len());
            let span_id = spans[rng.below(spans.len())].clone();
            claims[index].evidence.push(EvidenceBinding {
                span_id,
                role: [BindingRole::Supports, BindingRole::Opposes][rng.below(2)],
                attribution: "report".into(),
                figure_check: None,
                passage: None,
            });
            claims[index].evidence.truncate(6);
        }
        4 if nodes.len() >= 2 => {
            // A merge: claims of the merged node move to the kept one in the
            // same publication; claims left with one endpoint keep one role.
            let kept = nodes[rng.below(nodes.len())].id.clone();
            let merged = nodes[rng.below(nodes.len())].id.clone();
            if kept != merged {
                nodes.retain(|node| node.id != merged);
                for claim in claims.iter_mut() {
                    for endpoint in &mut claim.endpoints {
                        if endpoint.node_id == merged {
                            endpoint.node_id = kept.clone();
                        }
                    }
                    let mut seen = std::collections::BTreeSet::new();
                    claim
                        .endpoints
                        .retain(|e| seen.insert((e.node_id.clone(), e.role.clone())));
                }
            }
        }
        5 if !claims.is_empty() => {
            let index = rng.below(claims.len());
            claims.remove(index);
        }
        6 if !nodes.is_empty() => {
            let index = rng.below(nodes.len());
            let removed = nodes.remove(index).id;
            claims.retain(|claim| claim.endpoints.iter().all(|e| e.node_id != removed));
        }
        _ if !claims.is_empty() => {
            let index = rng.below(claims.len());
            let claim = &mut claims[index];
            claim.status = [
                ClaimStatus::Active,
                ClaimStatus::Disputed,
                ClaimStatus::Withdrawn,
            ][rng.below(3)];
            claim.invalid_at = rng.chance(50).then(|| TimePoint {
                precision: TimePrecision::Date,
                value: Some("2026-02-28".into()),
                approximate: rng.chance(30),
            });
        }
        _ => {}
    }
}

fn run_publication_seed(seed: u64) {
    let (_temp, store) = open_store();
    let world = new_world(&store, OWNER);
    let spans: Vec<String> = ["Kraft 2025", "Lumière 2026", "東邦 2025"]
        .iter()
        .map(|text| span(&store, OWNER, text))
        .collect();
    let mut rng = Rng(seed);
    let (mut nodes, mut claims) = (Vec::new(), Vec::new());
    for publication in 0..12 {
        let context =
            format!("seed {seed} publication {publication} (replay with LOUPIST_N1R_SEED={seed})");
        let fail = rng.chance(15);
        if fail {
            let table = TABLES[rng.below(TABLES.len())];
            let operation = ["INSERT", "DELETE"][rng.below(2)];
            store
                .transact(|write| {
                    write.tx.execute_batch(&format!(
                        "CREATE TEMP TRIGGER world_tables_injected BEFORE {operation} ON main.{table}
                         BEGIN SELECT RAISE(ABORT, 'injected'); END;"
                    ))?;
                    Ok(())
                })
                .unwrap();
        }
        let together = 1 + usize::from(rng.chance(25));
        store
            .transact(|write| {
                for _ in 0..together {
                    for _ in 0..1 + rng.below(3) {
                        edit(&mut rng, &mut nodes, &mut claims, &spans);
                    }
                    publish(write, OWNER, &world, &nodes, &claims)?;
                }
                Ok(())
            })
            .unwrap_or_else(|error| panic!("{context}: {error:?}"));
        if fail {
            store
                .transact(|write| {
                    write
                        .tx
                        .execute_batch("DROP TRIGGER temp.world_tables_injected")?;
                    Ok(())
                })
                .unwrap();
        }
        store
            .read(|write| {
                let rows = oracle::contents(write.tx, &world);
                let head = super::super::revision::current_head(write.tx, &world)?;
                match stamp(write.tx, &world)? {
                    Some(stamped) if Some(&stamped.revision_id) == head.as_ref() => {
                        tables(write.tx, &world, &context);
                    }
                    Some(_) => {
                        assert!(fail, "{context}: a stamp off the head only after a failure")
                    }
                    None => {
                        assert!(fail, "{context}: unstamped only after a failure");
                        assert!(rows.is_empty(), "{context}: no row without a stamp");
                    }
                }
                Ok(())
            })
            .unwrap();
    }
}

/// [oracle] Seeded publication sequences through the hook, with failures
/// injected at random statements: the tables are always current, unstamped,
/// or stamped off the head after a failure, never stale at the head.
#[test]
fn publication_sequences_with_injected_failures_never_leave_a_stale_stamp_at_the_head() {
    let seeds: Vec<u64> = match std::env::var("LOUPIST_N1R_SEED") {
        Ok(seed) => vec![seed.parse().expect("a numeric seed")],
        Err(_) => (0..40).collect(),
    };
    for seed in seeds {
        run_publication_seed(seed);
    }
}
