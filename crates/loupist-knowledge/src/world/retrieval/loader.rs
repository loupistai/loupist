use super::*;
use crate::{ingest::SourceRows, Pin};
use rusqlite::{named_params, Row};

const REVISIONS: &str = "
SELECT r.seq, r.revision, r.predecessor, r.withdrawn, r.body, r.checksum, r.origin_taint_json, r.authority_rank,
       a.audience, a.reviewable, a.payload, a.projection_checksum,
       p.object_key, p.origin_taint_json AS passage_origins, p.authority_rank AS passage_rank,
       p.digest, p.payload AS evidence, q.route, b.source
FROM world_revision r
LEFT JOIN revision_access a ON a.destination=r.destination AND a.seq=r.seq
    AND a.source_checksum=r.checksum AND a.policy_version=1
LEFT JOIN binding b ON b.scope=:scope AND b.route=json_extract(a.payload,'$.pin.routeId')
    AND b.generation=1 AND b.source=json_extract(a.payload,'$.pin.object.sourceId')
LEFT JOIN route_access g ON g.scope=b.scope AND g.route=b.route AND g.generation=b.generation
    AND g.viewer=:viewer AND g.scope_epoch=:epoch AND g.epoch=1 AND g.enabled=1
LEFT JOIN acquisition q ON q.scope=g.scope AND q.route=g.route AND q.viewer=g.viewer
    AND q.epoch=g.epoch
    AND (SELECT count(*) FROM route_access WHERE scope=b.scope AND route=b.route)=1
    AND (SELECT count(*) FROM acquisition WHERE scope=b.scope AND route=b.route)=1
LEFT JOIN passage p ON p.object_key=q.object_key
WHERE r.destination=:destination AND r.seq>=:first ORDER BY r.seq";

fn verify_pin(row: &Row<'_>, s: &Session<'_>, pin: &Pin, key: &str) -> Result<()> {
    if pin.grant_epoch != 1
        || row.get::<_, Option<String>>("route")?.as_ref() != Some(&pin.route_id)
        || row.get::<_, Option<String>>("source")?.as_ref() != Some(&pin.object.source_id)
        || row.get::<_, Option<String>>("object_key")?.as_deref() != Some(key)
        || row.get::<_, Option<String>>("digest")?.as_ref() != Some(&pin.digest)
        || s.binding(&pin.route_id, 1, &pin.object.source_id)? != pin.binding
    {
        return Err(Error::Denied);
    }
    let bytes = row
        .get::<_, Option<Vec<u8>>>("evidence")?
        .ok_or(Error::Unavailable)?;
    pin.verified_selection(&bytes).map(|_| ())
}

struct Active {
    seq: i64,
    source_aliases: usize,
}

#[derive(Default)]
pub(super) struct Replay {
    roots: HashMap<String, i64>,
    heads: HashMap<i64, Active>,
    pub restricted: BTreeMap<i64, Value>,
    pub unavailable: bool,
}

impl Replay {
    fn resume(&self, graph: WorldCsr) -> Facts {
        graph
            .assertions
            .into_iter()
            .map(|a| {
                let mut fact = a.fact;
                let root = self.roots[&fact.citation.revision_id];
                let head = &self.heads[&root];
                // Graph identity resolution appends aliases that may change after a write.
                fact.aliases.truncate(head.source_aliases);
                (head.seq, fact)
            })
            .collect()
    }

    fn shadow(&mut self, root: i64, facts: &mut Facts) {
        self.restricted.remove(&root);
        if let Some(head) = self.heads.remove(&root) {
            facts.remove(&head.seq);
        }
    }
}

impl Cut {
    pub(super) fn load(
        &self,
        s: &Session<'_>,
        sequence: i64,
        prefix: Option<(Replay, WorldCsr)>,
        live: &impl Fn() -> bool,
    ) -> Result<(Facts, Replay)> {
        let (mut facts, mut replay) = match prefix {
            Some((replay, graph)) => (replay.resume(graph), replay),
            None => (Facts::new(), Replay::default()),
        };
        let mut count = replay.roots.len() as i64;
        // A cold replay must also detect corrupt nonpositive sequences.
        let first = if count == 0 { i64::MIN } else { count + 1 };
        let mut stmt = s.db.prepare_cached(REVISIONS)?;
        let mut rows = stmt.query(named_params! {
            ":scope": s.scope,
            ":viewer": s.ctx.viewer_id,
            ":epoch": s.epoch,
            ":destination": self.destination,
            ":first": first,
        })?;
        let mut batch = None;
        let mut resumed = count != 0;
        while let Some(row) = rows.next()? {
            if !live() {
                return Err(Error::Denied);
            }
            count += 1;
            let seq: i64 = row.get(0)?;
            let revision: String = row.get(1)?;
            let previous: Option<String> = row.get(2)?;
            let body: String = row.get(4)?;
            let checksum: String = row.get(5)?;
            if seq != count {
                return Err(Error::Storage);
            }
            let stored = Trust::stored(row.get::<_, Option<String>>(6)?.as_deref(), row.get(7)?);
            let verified =
                access::verify_projection(s, &self.destination, seq, &body, &checksum, row)?;
            let key = verified
                .pin
                .as_ref()
                .map(|pin| pin.object.key(&s.ctx.scope.host_id))
                .transpose()?;
            let change = &verified.change;
            if self.reader == Reader::Desktop {
                if let Some(raw) = change["importSource"].as_str() {
                    resumed = false;
                    batch = SourceRows::read(raw)
                        .filter(|_| change["figure"]["digest"] == digest(raw.as_bytes()))
                        .map(|rows| (change["figure"]["review"].clone(), rows));
                }
            }
            let root = match previous {
                Some(id) => *replay.roots.get(&id).ok_or(Error::Storage)?,
                None => seq,
            };
            replay.roots.insert(revision.clone(), root);
            let recorded_at = field(change, "recordedAt")?;
            let withdrawn = row.get::<_, bool>(3)?;
            // A withdrawal revokes the entire chat lineage, including earlier historical cuts.
            if let Some(at) = self.as_of {
                if micros(recorded_at)? > at && !(withdrawn && self.reader == Reader::Chat) {
                    continue;
                }
            }
            let edit = &change["edit"];
            if withdrawn {
                replay.shadow(root, &mut facts);
                continue;
            }
            if edit["available"] != true {
                continue;
            }
            // An inaccessible successor must still shadow the old assertion.
            replay.shadow(root, &mut facts);
            let pin = verified.pin.as_ref().ok_or(Error::Invalid)?;
            if pin.object.revision != revision
                || pin.object.author_route(pin.selection)? != pin.route_id
                || digest(field(edit, "source")?.as_bytes()) != pin.digest
            {
                return Err(Error::Storage);
            }
            match verify_pin(row, s, pin, &key.ok_or(Error::Invalid)?) {
                Ok(()) => (),
                Err(Error::Denied | Error::Missing | Error::Unavailable) => {
                    replay.unavailable = true;
                    continue;
                }
                Err(e) => return Err(e),
            }
            let passage = Trust::stored(
                row.get::<_, Option<String>>("passage_origins")?.as_deref(),
                row.get("passage_rank")?,
            );
            let access = verified.access(stored, passage);
            let rank = access.trust.rank;
            let Some(origins) = self.reader.origins(access.audience, access.trust) else {
                if self.reader == Reader::Public {
                    replay.restricted.insert(
                        root,
                        json!({"revisionId":revision,"recordedAt":recorded_at}),
                    );
                }
                continue;
            };
            let record = &change["figure"]["record"];
            let mut cell = None;
            let mut raw_row = None;
            let mut identifiers = None;
            let mut aliases = Vec::new();
            let mut name_only = false;
            let observation = if record.is_object() {
                // A promotion can reference an earlier import. Do not cache raw source rows.
                if self.reader == Reader::Desktop && resumed {
                    return self.load(s, sequence, None, live);
                }
                let obs: ObservationRecord = serde_json::from_value(record["observation"].clone())
                    .map_err(|_| Error::Storage)?;
                if self
                    .valid_at
                    .is_some_and(|at| at < obs.measurement.end_us - 1)
                {
                    continue;
                }
                let subject = &record["subject"];
                let claim: Option<crate::ingest::Claim> =
                    serde_json::from_value(subject["claim"].clone()).map_err(|_| Error::Storage)?;
                if let Some(c) = &claim {
                    identifiers = c.identifiers(field(subject, "name")?);
                    name_only = subject["reference"] == "source"
                        && c.ticker.is_empty()
                        && identifiers.is_none();
                    if !c.ticker.is_empty() {
                        aliases.push(c.ticker.clone());
                    }
                }
                let class = record["subject"]["assets"]
                    .as_array()
                    .and_then(|assets| {
                        assets
                            .iter()
                            .rev()
                            .find_map(|a| a[1]["security"]["shareClass"].as_str())
                    })
                    .or_else(|| {
                        claim
                            .as_ref()
                            .map(|c| c.terms.as_str())
                            .filter(|t| !t.is_empty())
                    });
                let mut source_cell = json!({
                    "sourceDigest":change["figure"]["digest"],"byteStart":record["start"],"byteEnd":record["end"],
                    "row":record["row"],"pointer":record["pointer"],"label":record["label"],
                    "shareClass":class
                });
                if let Some(label) = record["rawUnit"].as_str() {
                    source_cell["rawUnit"] = json!(label);
                }
                if subject["name"] != edit["from"] {
                    source_cell["subjectName"] = subject["name"].clone();
                }
                if let Some(category) = subject["assets"][0][1]["instrument"]["category"].as_str() {
                    source_cell["instrument"] = json!(category);
                }
                raw_row = batch
                    .as_ref()
                    .filter(|(review, _)| *review == change["figure"]["review"])
                    .and_then(|(_, rows)| rows.witness(record));
                cell = Some(source_cell);
                aliases.push(field(subject, "name")?.into());
                aliases.push(obs.measurement.asset_id.clone());
                if let Some(values) = subject["aliases"].as_array() {
                    for alias in values {
                        aliases.push(field(alias, "name")?.into());
                    }
                }
                Some(obs)
            } else {
                None
            };
            let (byte_start, byte_end) = (pin.selection.start, pin.selection.end);
            let excerpt = field(edit, "source")?
                .get(byte_start as usize..byte_end as usize)
                .ok_or(Error::Storage)?
                .into();
            replay.heads.insert(
                root,
                Active {
                    seq,
                    source_aliases: aliases.len(),
                },
            );
            facts.insert(
                seq,
                Fact {
                    origins,
                    rank,
                    can_review: access.can_review
                        && self.as_of.is_none()
                        && self.valid_at.is_none(),
                    promoted: access.audience == Audience::Project && change["promoted"] == true,
                    span: match &cell {
                        Some(c) => crate::json(c)?,
                        None => format!("{}:{byte_start}:{byte_end}", pin.digest),
                    },
                    citation: Citation {
                        revision_id: revision,
                        byte_start,
                        byte_end,
                        selected_digest: pin.selected_digest.clone(),
                        cell,
                    },
                    recorded_at: recorded_at.into(),
                    from: field(edit, "from")?.into(),
                    to: field(edit, "to")?.into(),
                    relation: field(edit, "relation")?.into(),
                    title: field(edit, "title")?.into(),
                    url: edit["url"].as_str().map(str::to_owned),
                    raw_row,
                    identifiers,
                    excerpt,
                    aliases,
                    name_only,
                    observation,
                    checksum,
                },
            );
        }
        if count != sequence {
            return Err(Error::Storage);
        }
        Ok((facts, replay))
    }
}
