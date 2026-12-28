use crate::{
    belief::{TaintClass, Trust},
    digest, fingerprint,
    journal::parse_pin,
    json,
    scope::Session,
    Error, Result,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Audience {
    Public,
    Desktop,
    Project,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Reader {
    Desktop,
    Chat,
    Public,
}

impl Reader {
    pub(crate) fn new(desktop: bool, chat: bool) -> Result<Self> {
        match (desktop, chat) {
            (true, true) => Err(Error::Invalid),
            (true, false) => Ok(Self::Desktop),
            (false, true) => Ok(Self::Chat),
            (false, false) => Ok(Self::Public),
        }
    }
}

pub(crate) struct Access {
    pub trust: Trust,
    pub audience: Audience,
    pub can_review: bool,
}

pub(crate) fn chat_save(change: &Value) -> bool {
    let edit = &change["edit"];
    edit["op"] == "save"
        && edit["available"] == true
        && edit.get("lens").is_none()
        && change.get("trace").is_none()
        && change.get("importDigest").is_none()
}

fn eligible(change: &Value) -> bool {
    let figure = &change["figure"];
    let direct = change.get("figure").is_none() && change.get("importSource").is_none();
    let structured = figure["record"].is_object()
        && figure.get("connector") == Some(&Value::Null)
        && figure["record"]["subject"]["reference"] != "local";
    chat_save(change) && (direct || structured)
}

fn trust(stored: Option<Trust>, passage: Option<Trust>) -> (Trust, bool) {
    let restricted = Trust::restricted();
    let verified = stored.as_ref() == Some(&restricted) && passage.as_ref() == Some(&restricted);
    let mut live = stored.unwrap_or_else(Trust::restricted);
    live.include(&passage.unwrap_or_else(Trust::restricted));
    (live, verified)
}

fn seal(
    d: &str,
    seq: i64,
    source: &str,
    audience: Audience,
    review: bool,
    payload: &str,
) -> Result<String> {
    fingerprint(
        "revision_access",
        (1, d, seq, source, audience, review, payload),
    )
}

pub(crate) struct Projection<'a> {
    pub destination: &'a str,
    pub seq: i64,
    pub body: &'a str,
    pub checksum: &'a str,
    pub stored: Option<Trust>,
    pub passage: Option<Trust>,
}

impl Projection<'_> {
    pub(crate) fn write(self, db: &Connection, change: &Value, project: bool) -> Result<()> {
        self.insert(db, change, project, false, true)
    }

    fn insert(
        self,
        db: &Connection,
        change: &Value,
        project: bool,
        private: bool,
        clear: bool,
    ) -> Result<()> {
        let Self {
            destination,
            seq,
            body,
            checksum,
            stored,
            passage,
        } = self;
        if digest(body.as_bytes()) != checksum {
            return Err(Error::Storage);
        }
        let (trust, verified) = trust(stored, passage);
        let review = verified && clear && eligible(change);
        let audience = if project && review {
            Audience::Project
        } else if private || trust.origins.contains(&TaintClass::CustomConnection) {
            Audience::Desktop
        } else {
            Audience::Public
        };
        let review = review && audience == Audience::Desktop;
        let payload = json(change)?;
        let binding = seal(destination, seq, checksum, audience, review, &payload)?;
        db.prepare_cached("INSERT INTO revision_access VALUES(?,?,?,?,1,?,?,?)")?
            .execute(params![
                destination,
                seq,
                checksum,
                binding,
                audience.name(),
                review,
                payload
            ])?;
        Ok(())
    }
}

impl Audience {
    fn name(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Desktop => "desktop",
            Self::Project => "project",
        }
    }
}

pub(crate) fn read(
    s: &Session<'_>,
    d: &str,
    seq: i64,
    body: &str,
    checksum: &str,
    stored: Option<Trust>,
) -> Result<(Value, Access)> {
    let mut statement = s.db.prepare_cached(
        "SELECT audience,reviewable,payload,projection_checksum FROM revision_access
         WHERE destination=? AND seq=? AND source_checksum=? AND policy_version=1",
    )?;
    let mut rows = statement.query(params![d, seq, checksum])?;
    let row = rows.next()?.ok_or(Error::Storage)?;
    let verified = verify_projection(s, d, seq, body, checksum, row)?;
    let passage = match &verified.pin {
        Some(pin) => s.stored_trust(&pin.object)?,
        None => None,
    };
    let access = verified.access(stored, passage);
    Ok((verified.change, access))
}

pub(crate) struct Verified {
    pub change: Value,
    pub pin: Option<crate::Pin>,
    audience: Audience,
    review: bool,
}

pub(crate) fn checked_projection(
    d: &str,
    seq: i64,
    body: &str,
    checksum: &str,
    row: &rusqlite::Row<'_>,
) -> Result<(Audience, bool, String)> {
    let audience = match row.get::<_, String>("audience")?.as_str() {
        "public" => Audience::Public,
        "desktop" => Audience::Desktop,
        "project" => Audience::Project,
        _ => return Err(Error::Storage),
    };
    let review: bool = row.get("reviewable")?;
    let payload: String = row.get("payload")?;
    if digest(body.as_bytes()) != checksum
        || seal(d, seq, checksum, audience, review, &payload)?
            != row.get::<_, String>("projection_checksum")?
    {
        return Err(Error::Storage);
    }
    Ok((audience, review, payload))
}

pub(crate) fn verify_projection(
    s: &Session<'_>,
    d: &str,
    seq: i64,
    body: &str,
    checksum: &str,
    row: &rusqlite::Row<'_>,
) -> Result<Verified> {
    let (audience, review, payload) = checked_projection(d, seq, body, checksum, row)?;
    let change: Value = serde_json::from_str(&payload).map_err(|_| Error::Storage)?;
    if change["author"] != s.ctx.viewer_id {
        return Err(Error::Denied);
    }
    if (review || audience == Audience::Project) && !eligible(&change) {
        return Err(Error::Storage);
    }
    let pin = change.get("pin").map(parse_pin).transpose()?;
    Ok(Verified {
        change,
        pin,
        audience,
        review,
    })
}

impl Verified {
    pub fn access(&self, stored: Option<Trust>, passage: Option<Trust>) -> Access {
        let mut audience = self.audience;
        let (mut trust, verified) = trust(stored, passage);
        if (audience == Audience::Project && !verified)
            || (audience == Audience::Public
                && trust.origins.contains(&TaintClass::CustomConnection))
        {
            audience = Audience::Desktop;
        }
        if audience != Audience::Public {
            trust.origins.insert(TaintClass::CustomConnection);
        }
        Access {
            trust,
            audience,
            can_review: self.review && verified,
        }
    }
}

// A workspace marker describes an older disclosure boundary. It is never a project grant.
fn normalize_historical(change: &mut Value) -> Result<(bool, bool)> {
    let structured = change.get("figure").is_some();
    let mut marked = false;
    let mut unambiguous = true;
    for figure in [false, true] {
        let value = if figure {
            let Some(figure) = change.get_mut("figure") else {
                continue;
            };
            figure
        } else {
            &mut *change
        };
        let fields = value.as_object_mut().ok_or(Error::Storage)?;
        for key in ["audience", "canReview", "legacyPrivate", "promoted"] {
            if fields.remove(key).is_some() {
                unambiguous = false;
                marked = true;
            }
        }
        let scope = fields.remove("chatScope");
        let authored = fields.remove("chatAuthored");
        if scope.is_some() || authored.is_some() {
            unambiguous &= !marked
                && structured == figure
                && match (scope, authored) {
                    (Some(Value::String(scope)), None) => {
                        scope.len() == 64
                            && scope.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
                    }
                    (None, Some(Value::Bool(true))) => true,
                    _ => false,
                };
            marked = true;
        }
    }
    Ok((marked, unambiguous))
}

pub(crate) fn backfill(db: &Connection) -> Result<()> {
    let mut heads = db.prepare(
        "SELECT destination,scope,viewer,seq,source_body,source_digest,imported_seq
        FROM world_head LEFT JOIN journal_import USING(destination)",
    )?;
    let mut heads = heads.query([])?;
    let mut revisions = db.prepare("SELECT seq,body,checksum,origin_taint_json,authority_rank,pin
        FROM world_revision LEFT JOIN world_pin USING(destination,seq) WHERE destination=? ORDER BY seq")?;
    let mut lookup =
        db.prepare("SELECT origin_taint_json,authority_rank FROM passage WHERE object_key=?")?;
    while let Some(head) = heads.next()? {
        let destination: String = head.get(0)?;
        let scope: Value =
            serde_json::from_str(&head.get::<_, String>(1)?).map_err(|_| Error::Storage)?;
        let host = scope["hostId"].as_str().ok_or(Error::Storage)?;
        let viewer: String = head.get(2)?;
        let count: i64 = head.get(3)?;
        let source: Vec<u8> = head.get(4)?;
        let imported: i64 = head.get(6)?;
        if source.len() > 524288
            || digest(&source) != head.get::<_, String>(5)?
            || !(0..=count).contains(&imported)
        {
            return Err(Error::Storage);
        }
        let prefix: Vec<Value> = if source.is_empty() {
            vec![]
        } else {
            let mut envelope: Value =
                serde_json::from_slice(&source).map_err(|_| Error::Storage)?;
            if envelope["destination"] != destination || envelope["schema"] != 1 {
                return Err(Error::Storage);
            }
            serde_json::from_value(envelope["changes"].take()).map_err(|_| Error::Storage)?
        };
        if prefix.len() as i64 != imported {
            return Err(Error::Storage);
        }
        let mut rows = revisions.query([&destination])?;
        let mut seq = 0;
        while let Some(row) = rows.next()? {
            seq += 1;
            let body: String = row.get(1)?;
            let mut change: Value = serde_json::from_str(&body).map_err(|_| Error::Storage)?;
            if seq != row.get::<_, i64>(0)?
                || change["author"] != viewer
                || prefix
                    .get(seq as usize - 1)
                    .is_some_and(|expected| *expected != change)
            {
                return Err(Error::Storage);
            }
            let passage = if let Some(raw) = change.get("pin") {
                let pin = parse_pin(raw)?;
                if json(raw)? != row.get::<_, String>(5)?
                    || pin.digest
                        != digest(
                            change["edit"]["source"]
                                .as_str()
                                .ok_or(Error::Storage)?
                                .as_bytes(),
                        )
                {
                    return Err(Error::Storage);
                }
                lookup
                    .query_row([pin.object.key(host)?], |r| {
                        Ok(Trust::stored(
                            r.get::<_, Option<String>>(0)?.as_deref(),
                            r.get(1)?,
                        ))
                    })
                    .optional()?
                    .flatten()
            } else if change["edit"]["op"] == "remove" {
                None
            } else {
                return Err(Error::Storage);
            };
            let (private, clear) = normalize_historical(&mut change)?;
            Projection {
                destination: &destination,
                seq,
                body: &body,
                checksum: &row.get::<_, String>(2)?,
                stored: Trust::stored(row.get::<_, Option<String>>(3)?.as_deref(), row.get(4)?),
                passage,
            }
            .insert(db, &change, false, private, clear)?;
        }
        if seq != count {
            return Err(Error::Storage);
        }
    }
    if db.query_row("SELECT EXISTS(SELECT 1 FROM world_revision LEFT JOIN revision_access USING(destination,seq)
            WHERE source_checksum IS NOT checksum) OR EXISTS(SELECT 1 FROM pragma_foreign_key_check)",[], |r|r.get::<_,bool>(0))? {
        return Err(Error::Storage);
    }
    Ok(())
}
