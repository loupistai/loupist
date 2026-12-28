use crate::{access::checked_projection, digest, Document, Error, Result, Settings, Store};
use rusqlite::{params, TransactionBehavior::Deferred};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LensProof {
    scope: String,
    viewer: String,
    destination: String,
    epoch: i64,
    config_revision: i64,
    config_hash: String,
    proofs: Vec<Revision>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    checksum: String,
    pin: Option<Pin>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pin {
    route: String,
    source: String,
    object: String,
    digest: String,
}

impl Store {
    /// Host-only check for a migrated private Lens. Never return stored bodies to the indexer.
    pub fn verify_lens(&mut self, proof: &LensProof, live: impl Fn() -> bool) -> Result<()> {
        let LensProof {
            scope,
            viewer,
            destination,
            epoch,
            config_revision,
            config_hash,
            proofs,
        } = proof;
        if proofs.is_empty() || !live() {
            return Err(Error::Denied);
        }
        let tx = self.begin(Deferred)?;
        let document: String = tx.query_row(
            "SELECT c.document FROM world_head h
             JOIN scope_access a USING(scope,viewer)
             JOIN config c ON c.scope=h.scope AND c.revision=h.config_revision
             WHERE h.destination=? AND h.view='lens' AND h.scope=? AND h.viewer=?
             AND a.enabled=1 AND a.epoch=h.epoch AND a.epoch>0 AND a.epoch=?
             AND h.seq=? AND h.config_revision=?
             AND h.config_revision=(SELECT MAX(revision) FROM config WHERE scope=h.scope)",
            params![
                destination,
                scope,
                viewer,
                epoch,
                proofs.len() as i64,
                config_revision
            ],
            |r| r.get(0),
        )?;
        if digest(document.as_bytes()) != *config_hash
            || !matches!(serde_json::from_str::<Document>(&document), Ok(Document { settings: Settings::Fields(_), pins }) if pins.is_empty())
        {
            return Err(Error::Denied);
        }
        let owner: serde_json::Value = serde_json::from_str(scope).map_err(|_| Error::Denied)?;
        let host = owner["hostId"].as_str().ok_or(Error::Denied)?;
        let mut pin = tx.prepare(
            "SELECT p.payload FROM binding b
             JOIN route_access a USING(scope,route,generation)
             JOIN acquisition q USING(scope,route,viewer,epoch)
             JOIN passage p USING(object_key)
             WHERE b.scope=? AND b.route=? AND b.generation=1 AND b.source=?
             AND a.scope_epoch=? AND a.viewer=? AND a.enabled=1 AND a.epoch=1 AND p.digest=? AND q.object_key=?
             AND (SELECT count(*) FROM route_access WHERE scope=b.scope AND route=b.route)=1
             AND (SELECT count(*) FROM acquisition WHERE scope=b.scope AND route=b.route)=1")?;
        let mut revisions = tx.prepare(
            "SELECT r.seq,r.body,r.checksum,a.projection_checksum,a.audience,a.reviewable,a.payload
             FROM world_revision r JOIN revision_access a USING(destination,seq)
             WHERE r.destination=? AND a.source_checksum=r.checksum AND a.policy_version=1 ORDER BY r.seq")?;
        let mut rows = revisions.query([destination])?;
        for (index, expected) in proofs.iter().enumerate() {
            let row = rows.next()?.ok_or(Error::Denied)?;
            let seq: i64 = row.get("seq")?;
            if !live()
                || seq != index as i64 + 1
                || row.get::<_, String>("checksum")? != expected.checksum
            {
                return Err(Error::Denied);
            }
            let body: String = row.get("body")?;
            checked_projection(destination, seq, &body, &expected.checksum, row)?;
            let change: serde_json::Value =
                serde_json::from_str(&body).map_err(|_| Error::Denied)?;
            if change["author"] != *viewer {
                return Err(Error::Denied);
            }
            if change["edit"]["op"] == "save" {
                let p = expected.pin.as_ref().ok_or(Error::Denied)?;
                let stored = crate::journal::parse_pin(&change["pin"])?;
                if stored.route_id != p.route
                    || stored.grant_epoch != 1
                    || stored.object.source_id != p.source
                    || stored.object.key(host)? != p.object
                    || stored.digest != p.digest
                    || stored.binding
                        != crate::fingerprint("binding", (scope, &p.route, 1, &p.source))?
                {
                    return Err(Error::Denied);
                }
                let bytes: Vec<u8> = pin.query_row(
                    params![scope, p.route, p.source, epoch, viewer, p.digest, p.object],
                    |r| r.get(0),
                )?;
                stored.verified_selection(&bytes)?;
            } else if change["edit"]["op"] != "remove" || expected.pin.is_some() {
                return Err(Error::Denied);
            }
        }
        if rows.next()?.is_some() || !live() {
            return Err(Error::Denied);
        }
        Ok(())
    }
}
