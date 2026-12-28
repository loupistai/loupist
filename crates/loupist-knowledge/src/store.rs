use crate::{
    fingerprint, id, json, scope::Session, Actor, Apply, Config, Context, Document, Draft,
    DraftPut, Error, Operation, Pin, Preview, Proposal, Receipt, Result, Settings, State,
};
use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
    TransactionBehavior::{Deferred, Immediate},
};
use std::path::Path;

impl Drop for Store {
    fn drop(&mut self) {
        // SQLite checkpoints the WAL on last close.
        let _ = self.db.execute_batch("PRAGMA synchronous=FULL");
    }
}

enum RevisionUse {
    SharedHead,
    Rollback,
}

pub struct Store {
    db: Connection,
    schema_version: i64,
    pub(crate) retrieval: crate::world::retrieval::Cache,
}

const VERSION: i64 = 7;
const APPLICATION_ID: i64 = 0x41494531;
const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../migrations/0001.sql")),
    (2, include_str!("../migrations/0002.sql")),
    (3, include_str!("../migrations/0003.sql")),
    (4, include_str!("../migrations/0004.sql")),
    (5, include_str!("../migrations/0005.sql")),
    (6, include_str!("../migrations/0006.sql")),
    (7, include_str!("../migrations/0007.sql")),
];

fn execute_migration(db: &Connection, sql: &str) -> rusqlite::Result<()> {
    // SQLite preserves DDL line endings in sqlite_schema, which we fingerprint verbatim.
    db.execute_batch(&sql.replace("\r\n", "\n"))
}

fn header(db: &Connection) -> Result<(i64, i64)> {
    Ok((
        db.query_row("PRAGMA main.application_id", [], |r| r.get(0))?,
        db.query_row("PRAGMA main.user_version", [], |r| r.get(0))?,
    ))
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Layout {
    version: i64,
    count: usize,
    digest: String,
}

fn layouts() -> Result<&'static [Layout]> {
    static LAYOUTS: std::sync::OnceLock<serde_json::Result<Vec<Layout>>> =
        std::sync::OnceLock::new();
    LAYOUTS
        .get_or_init(|| serde_json::from_str(include_str!("../schema-manifest.json")))
        .as_deref()
        .map_err(|_| Error::Unavailable)
}

fn require_compatible(db: &Connection, header: (i64, i64)) -> Result<()> {
    let layout = layouts()?
        .iter()
        .find(|layout| header == (APPLICATION_ID, layout.version))
        .ok_or(Error::Unsupported)?;
    let mut stmt = db.prepare(
        "SELECT type,name,tbl_name,sql FROM main.sqlite_schema
         WHERE NOT (type='table' AND name=tbl_name AND (
            (name='sqlite_stat1' AND sql IS 'CREATE TABLE sqlite_stat1(tbl,idx,stat)') OR
            (name='sqlite_stat4' AND sql IS 'CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)')
         ))
         ORDER BY type,name LIMIT ?",
    )?;
    let schema = stmt
        .query_map([layout.count as i64 + 1], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if schema.len() != layout.count || fingerprint("schema", schema)? != layout.digest {
        return Err(Error::Unsupported);
    }
    Ok(())
}

impl Store {
    /// Open only a host-owned path inside an isolated private profile.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::connect(path.as_ref(), false, true)
    }

    pub fn open_existing(path: impl AsRef<Path>) -> Result<Self> {
        Self::connect(path.as_ref(), false, false)
    }

    pub fn upgrade_stage(path: impl AsRef<Path>) -> Result<Self> {
        Self::connect(path.as_ref(), true, false)
    }

    pub fn capabilities() -> Result<serde_json::Value> {
        Ok(serde_json::json!({"protocol":2,"knowledge":VERSION,"layouts":layouts()?}))
    }

    fn connect(path: &Path, upgrading: bool, create: bool) -> Result<Self> {
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let mut db = Connection::open_with_flags(path, flags)?;
        db.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;
             PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000;",
        )?;
        let tx = db.transaction_with_behavior(Immediate)?;
        let (app, version) = header(&tx)?;
        match (app, version) {
            (0, 0)
                if create
                    && !tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM sqlite_schema)",
                        [],
                        |r| r.get::<_, bool>(0),
                    )? =>
            {
                tx.pragma_update(None, "application_id", APPLICATION_ID)?;
            }
            (APPLICATION_ID, VERSION) if !upgrading => require_compatible(&tx, (app, version))?,
            (APPLICATION_ID, old) if upgrading && (1..VERSION).contains(&old) => {
                require_compatible(&tx, (app, version))?
            }
            (APPLICATION_ID, old) if (1..VERSION).contains(&old) => {
                require_compatible(&tx, (app, version))?;
                return Err(Error::UpgradeRequired);
            }
            (APPLICATION_ID, newer) if newer > VERSION => return Err(Error::NewerData),
            _ => return Err(Error::Unsupported),
        }
        for &(next, sql) in MIGRATIONS {
            if version < next {
                execute_migration(&tx, sql)?;
                if header(&tx)? != (APPLICATION_ID, next) {
                    return Err(Error::Unsupported);
                }
                require_compatible(&tx, (APPLICATION_ID, next))?;
                if next == 6 && upgrading {
                    crate::access::backfill(&tx)?;
                }
            }
        }
        let schema_version = tx.query_row("PRAGMA main.schema_version", [], |r| r.get(0))?;
        tx.commit()?;
        let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        if mode != "wal" && mode != "memory" {
            return Err(Error::Storage);
        }
        if !upgrading {
            db.execute_batch("PRAGMA synchronous=NORMAL")?;
        }
        Ok(Self {
            schema_version,
            db,
            retrieval: Default::default(),
        })
    }

    pub fn provision_project(
        &mut self,
        ctx: &Context,
        request: &str,
        live: impl Fn() -> bool,
    ) -> Result<()> {
        if ctx.actor != Actor::User
            || !matches!(ctx.scope.owner, crate::Owner::Project(_))
            || !live()
        {
            return Err(Error::Denied);
        }
        let scope = ctx.scope.key()?;
        for part in [
            &ctx.viewer_id,
            &ctx.workspace_id,
            &ctx.session_id,
            &ctx.caller_key,
        ] {
            id(part)?;
        }
        self.db.execute_batch("PRAGMA synchronous=FULL")?;
        let result = (|| {
            let tx = self.begin(Immediate)?;
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM config WHERE scope=?)",
                [&scope],
                |r| r.get(0),
            )? {
                return Err(Error::HeadConflict);
            }
            // Only create the initial viewer. Never revive a revoked grant or add another viewer.
            tx.execute(
                "INSERT INTO scope_access(scope,viewer,epoch,enabled)
                SELECT ?1,?2,1,1 WHERE NOT EXISTS(SELECT 1 FROM scope_access WHERE scope=?1)",
                params![scope, ctx.viewer_id],
            )?;
            let enabled: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM scope_access WHERE scope=? AND viewer=? AND enabled=1 AND epoch>0)",
                params![scope,ctx.viewer_id], |r| r.get(0))?;
            if !enabled || !live() {
                return Err(Error::Denied);
            }
            let document = json(&Document {
                settings: Settings::Fields(crate::Definition {
                    version: 1,
                    fields: vec![crate::Field {
                        id: "item".into(),
                        label: "Item".into(),
                        kind: crate::FieldKind::Text,
                    }],
                    view: None,
                    operations: vec![],
                }),
                pins: vec![],
            })?;
            let audience = json(&(&ctx.viewer_id, &ctx.workspace_id, &ctx.session_id))?;
            let principal = json(&(audience, ctx.actor, &ctx.caller_key))?;
            let digest = crate::digest(json(&(&scope, &principal, &document))?.as_bytes());
            tx.execute("INSERT INTO config(scope,revision,parent,document,preview_hash,approved_by,request_id)
                VALUES (?,1,0,?,?,?,?)", params![scope,document,digest,principal,request])?;
            if !live() {
                return Err(Error::Denied);
            }
            tx.commit()?;
            Ok(())
        })();
        self.db.execute_batch("PRAGMA synchronous=NORMAL")?;
        result
    }

    pub(crate) fn begin(&mut self, mode: TransactionBehavior) -> Result<Transaction<'_>> {
        let tx = self.db.transaction_with_behavior(mode)?;
        // A newer owner may have migrated the file since this handle opened.
        let (app, version) = header(&tx)?;
        if app != APPLICATION_ID || version != VERSION {
            return Err(Error::Unsupported);
        }
        let version_cookie =
            tx.query_row("PRAGMA main.schema_version", [], |r| r.get::<_, i64>(0))?;
        if self.schema_version != version_cookie {
            require_compatible(&tx, (app, version))?;
            self.schema_version = version_cookie;
        }
        Ok(tx)
    }

    pub fn config(&mut self, ctx: &Context) -> Result<Config> {
        self.transaction(ctx, Deferred, |s| s.current())
    }

    pub fn draft(&mut self, ctx: &Context, draft_id: &str) -> Result<Option<Draft>> {
        self.transaction(ctx, Deferred, |s| s.draft(draft_id))
    }

    pub fn preview(&mut self, ctx: &Context, draft_id: &str) -> Result<Preview> {
        self.transaction(ctx, Deferred, |s| s.preview(draft_id))
    }

    pub fn receipt(&mut self, ctx: &Context, request_id: &str) -> Result<Option<Receipt>> {
        self.transaction(ctx, Deferred, |s| s.receipt(request_id))
    }

    pub fn put_draft(&mut self, ctx: &Context, input: &DraftPut) -> Result<Receipt> {
        self.transaction(ctx, Immediate, |s| {
            if input.version != 1 {
                return Err(Error::Unsupported);
            }
            id(&input.draft_id)?;
            id(&input.request_id)?;
            if input.intent.len() > 8192
                || input.questions.len() > 16
                || input.questions.iter().any(|q| q.len() > 1024)
                || json(input)?.len() > 65536
            {
                return Err(Error::Invalid);
            }
            let digest = s.fingerprint("draft", input)?;
            if let Some(receipt) = s.replay(&input.request_id, &digest)? {
                return Ok(receipt);
            }
            if s.head()? != input.base {
                return Err(Error::HeadConflict);
            }
            let prior = s.draft(&input.draft_id)?;
            if prior.as_ref().map_or(0, |d| d.revision) != input.expected_revision {
                return Err(Error::DraftConflict);
            }
            let (document, rollback_from) = match &input.proposal {
                Proposal::Edit(doc) => {
                    s.check_pins(&doc.pins)?;
                    (doc.clone(), None)
                }
                Proposal::Rollback { revision } if *revision >= 0 && *revision < input.base => (
                    s.document(*revision, RevisionUse::Rollback)?,
                    Some(*revision),
                ),
                Proposal::Rollback { .. } => return Err(Error::Missing),
            };
            let draft = Draft {
                draft_id: input.draft_id.clone(),
                revision: input.expected_revision + 1,
                base: input.base,
                epoch: s.epoch,
                intent: input.intent.clone(),
                questions: input.questions.clone(),
                document,
                rollback_from,
            };
            s.db.execute(
                "DELETE FROM confirmation WHERE scope=? AND audience=? AND id=?",
                params![s.scope, s.audience, draft.draft_id],
            )?;
            s.db.execute(
                "INSERT INTO draft (scope,audience,id,body) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(scope,audience,id) DO UPDATE SET body=?4",
                params![s.scope, s.audience, draft.draft_id, json(&draft)?],
            )?;
            s.record(
                &input.request_id,
                Operation::Draft,
                digest,
                &draft,
                input.base,
            )
        })
    }

    /// Trusted UI channel only. Call after verifying an explicit user decision on this review.
    /// Never expose this method through the command/tool dispatcher.
    pub fn confirm(&mut self, ctx: &Context, input: &Apply) -> Result<()> {
        self.transaction(ctx, Immediate, |s| {
            let fingerprint = s.apply_fingerprint(input)?;
            if s.replay(&input.request_id, &fingerprint)?.is_some() {
                return Ok(());
            }
            s.reviewed(input)?;
            s.db.execute(
                "INSERT INTO confirmation (scope,audience,id,fingerprint) VALUES (?1,?2,?3,?4)
                 ON CONFLICT(scope,audience,id) DO UPDATE SET fingerprint=?4",
                params![s.scope, s.audience, input.draft_id, fingerprint],
            )?;
            Ok(())
        })
    }

    /// Only the committed receipt may be used to notify downstream consumers.
    pub fn apply(&mut self, ctx: &Context, input: &Apply) -> Result<Receipt> {
        self.transaction(ctx, Immediate, |s| {
            let digest = s.apply_fingerprint(input)?;
            if let Some(receipt) = s.replay(&input.request_id, &digest)? {
                return Ok(Ok(receipt));
            }
            let consume = || {
                s.db.execute(
                    "DELETE FROM confirmation WHERE scope=? AND audience=? AND id=? AND fingerprint=?",
                    params![s.scope, s.audience, input.draft_id, digest],
                )
            };
            let draft = match s.reviewed(input) {
                Ok(draft) => draft,
                Err(error @ (Error::ReviewConflict | Error::HeadConflict)) => {
                    // Commit retirement before surfacing the conflict, even if visibility later returns.
                    consume()?;
                    return Ok(Err(error));
                }
                Err(error) => return Err(error),
            };
            if consume()? != 1 {
                return Err(Error::Unconfirmed);
            }
            let revision = draft.base + 1;
            s.db.execute(
                "INSERT INTO config (scope,revision,parent,document,rollback_from,preview_hash,
                 approved_by,request_id) VALUES (?,?,?,?,?,?,?,?)",
                params![
                    s.scope,
                    revision,
                    draft.base,
                    json(&draft.document)?,
                    draft.rollback_from,
                    input.preview_hash,
                    s.principal,
                    input.request_id
                ],
            )?;
            s.db.execute(
                "DELETE FROM draft WHERE scope=? AND audience=? AND id=?",
                params![s.scope, s.audience, draft.draft_id],
            )?;
            s.record(
                &input.request_id,
                Operation::Apply,
                digest,
                &draft,
                revision,
            )
            .map(Ok)
        })?
    }
}

impl Session<'_> {
    fn head(&self) -> Result<i64> {
        Ok(self.db.query_row(
            "SELECT coalesce(max(revision),0) FROM config WHERE scope=?",
            [&self.scope],
            |r| r.get(0),
        )?)
    }

    fn document(&self, revision: i64, usage: RevisionUse) -> Result<Document> {
        if revision == 0 {
            return Ok(Document {
                settings: Settings::Blank,
                pins: vec![],
            });
        }
        let (raw, publisher): (String, String) = self
            .db
            .query_row(
                "SELECT document,approved_by FROM config WHERE scope=? AND revision=?",
                params![self.scope, revision],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or(Error::Missing)?;
        let mut doc: Document = serde_json::from_str(&raw).map_err(|_| Error::Unsupported)?;
        doc.validate()?;
        // A publisher cannot restore their own revoked pins under a later grant.
        if matches!(usage, RevisionUse::Rollback)
            && crate::scope::publisher_viewer(&publisher)? == self.ctx.viewer_id
        {
            self.check_pins(&doc.pins)?;
        } else {
            self.authorize_shared_pins(&mut doc.pins)?;
        }
        Ok(doc)
    }

    pub(crate) fn current(&self) -> Result<Config> {
        let revision = self.head()?;
        let state = match self.document(revision, RevisionUse::SharedHead) {
            Ok(document) => State::Available(document),
            Err(Error::Denied | Error::Unavailable) => State::Restricted,
            Err(Error::Unsupported) => State::Unsupported,
            Err(err) => return Err(err),
        };
        Ok(Config { revision, state })
    }

    fn draft(&self, draft_id: &str) -> Result<Option<Draft>> {
        id(draft_id)?;
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT body FROM draft WHERE scope=? AND audience=? AND id=?",
                params![self.scope, self.audience, draft_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let draft: Draft = serde_json::from_str(&raw).map_err(|_| Error::Unsupported)?;
        if draft.epoch != self.epoch {
            return Err(Error::Denied);
        }
        self.check_pins(&draft.document.pins)?;
        Ok(Some(draft))
    }

    fn preview(&self, draft_id: &str) -> Result<Preview> {
        let draft = self.draft(draft_id)?.ok_or(Error::Missing)?;
        draft.document.validate()?;
        let before = self.current()?;
        if before.state == State::Unsupported {
            return Err(Error::Unsupported);
        }
        if draft.base != before.revision {
            return Err(Error::HeadConflict);
        }
        let preview_hash = fingerprint("preview", (&self.scope, &self.audience, &draft, &before))?;
        Ok(Preview {
            draft,
            before,
            preview_hash,
        })
    }

    fn reviewed(&self, input: &Apply) -> Result<Draft> {
        let preview = self.preview(&input.draft_id)?;
        if input.base != preview.draft.base || input.preview_hash != preview.preview_hash {
            return Err(Error::ReviewConflict);
        }
        Ok(preview.draft)
    }

    fn fingerprint(&self, operation: &str, request: &impl serde::Serialize) -> Result<String> {
        fingerprint(
            operation,
            (&self.scope, &self.principal, self.epoch, request),
        )
    }

    fn apply_fingerprint(&self, input: &Apply) -> Result<String> {
        if self.ctx.actor != Actor::User {
            return Err(Error::Denied);
        }
        if input.version != 1 {
            return Err(Error::Unsupported);
        }
        id(&input.request_id)?;
        id(&input.draft_id)?;
        if input.preview_hash.len() != 64
            || !input
                .preview_hash
                .bytes()
                .all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
        {
            return Err(Error::Invalid);
        }
        self.fingerprint("apply", input)
    }

    fn receipt(&self, request_id: &str) -> Result<Option<Receipt>> {
        id(request_id)?;
        let row: Option<(i64, String, String)> = self.db.query_row(
            "SELECT epoch,pins,body FROM receipt WHERE scope=? AND principal=? AND request_id=?",
            params![self.scope, self.principal, request_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).optional()?;
        let Some((epoch, pins, body)) = row else {
            return Ok(None);
        };
        if epoch != self.epoch {
            return Err(Error::Denied);
        }
        let pins: Vec<Pin> = serde_json::from_str(&pins).map_err(|_| Error::Storage)?;
        self.check_pins(&pins)?;
        Ok(Some(
            serde_json::from_str(&body).map_err(|_| Error::Storage)?,
        ))
    }

    fn replay(&self, request_id: &str, digest: &str) -> Result<Option<Receipt>> {
        let prior = self.receipt(request_id)?;
        if prior.as_ref().is_some_and(|r| r.digest != digest) {
            return Err(Error::RequestConflict);
        }
        Ok(prior)
    }

    fn record(
        &self,
        request_id: &str,
        operation: Operation,
        digest: String,
        draft: &Draft,
        revision: i64,
    ) -> Result<Receipt> {
        let receipt = Receipt {
            request_id: request_id.to_owned(),
            operation,
            digest,
            draft_id: draft.draft_id.clone(),
            draft_revision: draft.revision,
            revision,
        };
        self.db.execute(
            "INSERT INTO receipt (scope,request_id,principal,epoch,pins,body)
             VALUES (?,?,?,?,?,?)",
            params![
                self.scope,
                request_id,
                self.principal,
                self.epoch,
                json(&draft.document.pins)?,
                json(&receipt)?
            ],
        )?;
        Ok(receipt)
    }
}

#[test]
fn crlf_migrations_match_every_schema_manifest_fingerprint() {
    let db = Connection::open_in_memory().unwrap();
    db.pragma_update(None, "application_id", APPLICATION_ID)
        .unwrap();
    for &(version, sql) in MIGRATIONS {
        let crlf = sql.lines().collect::<Vec<_>>().join("\r\n");
        execute_migration(&db, &crlf).unwrap();
        assert_eq!(header(&db).unwrap(), (APPLICATION_ID, version));
        require_compatible(&db, (APPLICATION_ID, version)).unwrap();
    }
}
