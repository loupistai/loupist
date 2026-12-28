use crate::{id, json, Error, Result, Store};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Owner {
    Project(String),
    StandaloneBot(String),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    pub host_id: String,
    pub owner: Owner,
}

impl Scope {
    pub(crate) fn key(&self) -> Result<String> {
        id(&self.host_id)?;
        match &self.owner {
            Owner::Project(value) | Owner::StandaloneBot(value) => id(value)?,
        }
        json(self)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Actor {
    User,
    Agent,
}

/// Authenticated by the embedding host. Never accept these fields from a tool.
#[derive(Clone)]
pub struct Context {
    pub scope: Scope,
    pub viewer_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub caller_key: String,
    pub actor: Actor,
}

pub(crate) struct Session<'a> {
    pub db: &'a Connection,
    pub ctx: &'a Context,
    pub scope: String,
    pub audience: String,
    pub principal: String,
    pub epoch: i64,
}

pub(crate) fn publisher_viewer(principal: &str) -> Result<String> {
    let (audience, _, _): (String, String, String) =
        serde_json::from_str(principal).map_err(|_| Error::Storage)?;
    let (viewer, _, _): (String, String, String) =
        serde_json::from_str(&audience).map_err(|_| Error::Storage)?;
    Ok(viewer)
}

impl Store {
    pub fn explain_denial(&mut self, ctx: &Context) -> Result<Option<&'static str>> {
        use crate::{Document, Settings};
        if ctx.actor != Actor::User {
            return Err(Error::Denied);
        }
        let scope = ctx.scope.key()?;
        let tx = self.begin(TransactionBehavior::Deferred)?;
        let (known, enabled): (bool, bool) = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM scope_access WHERE scope=?1),
             EXISTS(SELECT 1 FROM scope_access WHERE scope=?1 AND viewer=?2 AND enabled=1 AND epoch>0)",
            params![scope, ctx.viewer_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if known && !enabled {
            return Ok(None);
        }
        let document: Option<String> = tx
            .query_row(
                "SELECT document FROM config WHERE scope=? ORDER BY revision DESC LIMIT 1",
                [scope],
                |r| r.get(0),
            )
            .optional()?;
        Ok(match document {
            None => Some("setup-required"),
            Some(body)
                if enabled
                    && matches!(serde_json::from_str::<Document>(&body),
                Ok(Document { settings: Settings::Off, pins }) if pins.is_empty()) =>
            {
                Some("disabled")
            }
            _ => None,
        })
    }

    /// Host administration only. Revocation retains the generation across re-grants.
    pub fn set_access(&mut self, scope: &Scope, viewer: &str, enabled: bool) -> Result<()> {
        id(viewer)?;
        let tx = self.begin(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO scope_access (scope,viewer,epoch,enabled) VALUES (?1,?2,1,?3)
             ON CONFLICT(scope,viewer) DO UPDATE SET enabled=?3, epoch=epoch+1
             WHERE enabled != ?3",
            params![scope.key()?, viewer, enabled],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn transaction<T>(
        &mut self,
        ctx: &Context,
        mode: TransactionBehavior,
        action: impl FnOnce(&Session<'_>) -> Result<T>,
    ) -> Result<T> {
        let scope = ctx.scope.key().map_err(|_| Error::Denied)?;
        for part in [
            &ctx.viewer_id,
            &ctx.workspace_id,
            &ctx.session_id,
            &ctx.caller_key,
        ] {
            id(part).map_err(|_| Error::Denied)?;
        }
        let tx = self.begin(mode)?;
        let epoch = tx
            .query_row(
                "SELECT epoch FROM scope_access WHERE scope=? AND viewer=? AND enabled=1",
                params![scope, ctx.viewer_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(Error::Denied)?;
        let audience = json(&(&ctx.viewer_id, &ctx.workspace_id, &ctx.session_id))?;
        let principal = json(&(&audience, ctx.actor, &ctx.caller_key))?;
        let result = action(&Session {
            db: &tx,
            ctx,
            scope,
            audience,
            principal,
            epoch,
        })?;
        tx.commit()?;
        Ok(result)
    }
}
