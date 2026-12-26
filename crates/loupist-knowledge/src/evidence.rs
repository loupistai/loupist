use crate::{digest, fingerprint, id, json, scope::Session, Context, Error, Result, Scope, Store};
use rusqlite::{
    params, OptionalExtension,
    TransactionBehavior::{Deferred, Immediate},
};
use serde::{Deserialize, Serialize};

mod author;

const MAX_BYTES: usize = 256 * 1024;
const MAX_PINS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObjectRef {
    pub source_id: String,
    pub object_id: String,
    pub revision: String,
    pub representation: String,
}

impl ObjectRef {
    pub(crate) fn key(&self, host: &str) -> Result<String> {
        for part in [
            host,
            &self.source_id,
            &self.object_id,
            &self.revision,
            &self.representation,
        ] {
            id(part)?;
        }
        json(&(host, self))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub start: u32,
    pub end: u32,
}

impl Selection {
    fn select(self, bytes: &[u8]) -> Result<&str> {
        if bytes.len() > MAX_BYTES || self.start >= self.end {
            return Err(Error::Invalid);
        }
        std::str::from_utf8(bytes)
            .ok()
            .and_then(|s| s.get(self.start as usize..self.end as usize))
            .ok_or(Error::Invalid)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pin {
    pub object: ObjectRef,
    pub route_id: String,
    pub binding: String,
    pub grant_epoch: i64,
    pub digest: String,
    pub selection: Selection,
    pub selected_digest: String,
}

impl Pin {
    pub(crate) fn verified_selection<'a>(&self, bytes: &'a [u8]) -> Result<&'a str> {
        if digest(bytes) != self.digest {
            return Err(Error::Unavailable);
        }
        let selected = self.selection.select(bytes)?;
        if digest(selected.as_bytes()) != self.selected_digest {
            return Err(Error::Unavailable);
        }
        Ok(selected)
    }
}

impl Store {
    /// The host verifies source equivalence before binding. None unlinks just this route.
    pub fn bind_route(&mut self, scope: &Scope, route: &str, source: Option<&str>) -> Result<()> {
        self.retrieval = Default::default();
        id(route)?;
        if let Some(source) = source {
            id(source)?;
        }
        let tx = self.begin(Immediate)?;
        tx.execute(
            "INSERT INTO binding (scope,route,generation,source) VALUES (?1,?2,1,?3)
             ON CONFLICT(scope,route) DO UPDATE SET generation=generation+1, source=?3
             WHERE source IS NOT ?3",
            params![scope.key()?, route, source],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Host-only grant for this viewer, route and verified source.
    pub fn set_route_access(
        &mut self,
        ctx: &Context,
        route: &str,
        source: &str,
        enabled: bool,
    ) -> Result<()> {
        self.retrieval = Default::default();
        id(route)?;
        id(source)?;
        self.transaction(ctx, Immediate, |s| {
            let generation: i64 =
                s.db.query_row(
                    "SELECT generation FROM binding WHERE scope=? AND route=? AND source=?",
                    params![s.scope, route, source],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or(Error::Denied)?;
            s.db.execute(
                "INSERT INTO route_access (scope,route,viewer,generation,scope_epoch,epoch,enabled)
                 VALUES (?1,?2,?3,?4,?5,1,?6)
                 ON CONFLICT(scope,route,viewer) DO UPDATE SET
                 generation=?4, scope_epoch=?5, epoch=epoch+1, enabled=?6
                 WHERE generation!=?4 OR scope_epoch!=?5 OR enabled!=?6",
                params![s.scope, route, ctx.viewer_id, generation, s.epoch, enabled],
            )?;
            Ok(())
        })
    }

    /// Host-only capture of explicitly permitted, bounded local UTF-8 bytes.
    pub fn capture(
        &mut self,
        ctx: &Context,
        route: &str,
        object: ObjectRef,
        bytes: &[u8],
        selection: Selection,
    ) -> Result<Pin> {
        self.capture_with_trust(
            ctx,
            route,
            object,
            bytes,
            selection,
            crate::belief::Trust::restricted(),
        )
    }

    pub fn capture_with_trust(
        &mut self,
        ctx: &Context,
        route: &str,
        object: ObjectRef,
        bytes: &[u8],
        selection: Selection,
        trust: crate::belief::Trust,
    ) -> Result<Pin> {
        self.retrieval = Default::default();
        if trust.origins.is_empty()
            || (trust
                .origins
                .contains(&crate::belief::TaintClass::CustomConnection)
                && matches!(
                    trust.rank,
                    crate::belief::AuthorityTier::OfficialFiling
                        | crate::belief::AuthorityTier::SecondaryWeb
                ))
        {
            return Err(Error::Invalid);
        }
        self.transaction(ctx, Immediate, |s| {
            let key = object.key(&ctx.scope.host_id)?;
            let (binding, grant_epoch) = s.route(route, &object.source_id)?;
            let selected_digest = digest(selection.select(bytes)?.as_bytes());
            let hash = digest(bytes);
            s.db.execute(
                "INSERT INTO passage (object_key,digest,payload,origin_taint_json,authority_rank) VALUES (?,?,?,?,?)
                 ON CONFLICT(object_key) DO NOTHING",
                params![key, hash, bytes, json(&trust.origins)?, trust.rank as u8],
            )?;
            let (prior, gone): (String, bool) = s.db.query_row(
                "SELECT digest, payload IS NULL FROM passage WHERE object_key=?",
                [&key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if gone {
                return Err(Error::Unavailable);
            }
            if prior != hash || s.trust(&object)? != trust {
                return Err(Error::Divergent);
            }
            s.db.execute(
                "INSERT INTO acquisition (scope,route,viewer,epoch,object_key)
                 VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING",
                params![s.scope, route, ctx.viewer_id, grant_epoch, key],
            )?;
            Ok(Pin {
                object,
                route_id: route.to_owned(),
                binding,
                grant_epoch,
                digest: hash,
                selection,
                selected_digest,
            })
        })
    }

    /// Owner deletion affects every route to this immutable representation on the host.
    pub fn remove_passage(&mut self, host: &str, object: &ObjectRef) -> Result<()> {
        self.retrieval = Default::default();
        let tx = self.begin(Immediate)?;
        tx.execute(
            "INSERT INTO passage (object_key,digest,payload) VALUES (?, '', NULL)
             ON CONFLICT(object_key) DO UPDATE SET payload=NULL",
            [object.key(host)?],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn resolve(&mut self, ctx: &Context, pin: &Pin) -> Result<String> {
        self.transaction(ctx, Deferred, |s| s.resolve(pin))
    }
}

impl Session<'_> {
    pub(crate) fn binding(&self, route: &str, generation: i64, source: &str) -> Result<String> {
        fingerprint("binding", (&self.scope, route, generation, source))
    }

    fn route(&self, route: &str, source: &str) -> Result<(String, i64)> {
        id(route)?;
        let (generation, epoch): (i64, i64) = self
            .db
            .query_row(
                "SELECT b.generation, a.epoch FROM route_access a
             JOIN binding b USING(scope,route,generation)
             WHERE scope=? AND route=? AND b.source=? AND a.viewer=?
             AND a.scope_epoch=? AND a.enabled=1",
                params![self.scope, route, source, self.ctx.viewer_id, self.epoch],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or(Error::Denied)?;
        let binding = self.binding(route, generation, source)?;
        Ok((binding, epoch))
    }

    fn current_grant(&self, pin: &Pin) -> Result<i64> {
        let (binding, epoch) = self.route(&pin.route_id, &pin.object.source_id)?;
        if binding != pin.binding {
            return Err(Error::Denied);
        }
        Ok(epoch)
    }

    pub(crate) fn resolve(&self, pin: &Pin) -> Result<String> {
        if self.current_grant(pin)? != pin.grant_epoch {
            return Err(Error::Denied);
        }
        self.read_acquisition(pin)
    }

    fn read_acquisition(&self, pin: &Pin) -> Result<String> {
        let key = pin.object.key(&self.ctx.scope.host_id)?;
        let bytes: Vec<u8> = self
            .db
            .query_row(
                "SELECT payload FROM acquisition JOIN passage USING(object_key)
             WHERE scope=? AND route=? AND viewer=? AND epoch=? AND object_key=?
             AND digest=? AND payload IS NOT NULL",
                params![
                    self.scope,
                    pin.route_id,
                    self.ctx.viewer_id,
                    pin.grant_epoch,
                    key,
                    pin.digest
                ],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(Error::Unavailable)?;
        pin.verified_selection(&bytes).map(str::to_owned)
    }

    pub(crate) fn resolve_shared(&self, pin: &mut Pin) -> Result<String> {
        pin.grant_epoch = self.current_grant(pin)?;
        self.read_acquisition(pin)
    }

    /// Project only the in-memory copy of a published revision onto the reader's grants.
    pub(crate) fn authorize_shared_pins(&self, pins: &mut [Pin]) -> Result<()> {
        if pins.len() > MAX_PINS {
            return Err(Error::Invalid);
        }
        for pin in pins {
            self.resolve_shared(pin)?;
        }
        Ok(())
    }

    pub(crate) fn check_pins(&self, pins: &[Pin]) -> Result<()> {
        if pins.len() > MAX_PINS {
            return Err(Error::Invalid);
        }
        for pin in pins {
            self.resolve(pin)?;
        }
        Ok(())
    }
}

impl Session<'_> {
    pub(crate) fn trust(&self, object: &ObjectRef) -> Result<crate::belief::Trust> {
        Ok(self
            .stored_trust(object)?
            .unwrap_or_else(crate::belief::Trust::restricted))
    }

    pub(crate) fn stored_trust(&self, object: &ObjectRef) -> Result<Option<crate::belief::Trust>> {
        Ok(self
            .db
            .query_row(
                "SELECT origin_taint_json,authority_rank FROM passage WHERE object_key=?",
                [object.key(&self.ctx.scope.host_id)?],
                |r| {
                    Ok(crate::belief::Trust::stored(
                        r.get::<_, Option<String>>(0)?.as_deref(),
                        r.get(1)?,
                    ))
                },
            )
            .optional()?
            .flatten())
    }
}
