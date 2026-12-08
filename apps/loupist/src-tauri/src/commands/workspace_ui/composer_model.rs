//! Profile-local choices refer to the model catalog of this app installation.

use std::{collections::BTreeMap, time::Duration};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use super::{map_store, text, with_draft_chat, DraftIdentity};
use crate::app::{AppState, CommandError};
use crate::store::{self, StoreResult};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComposerModelSelection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    plan_provider: Option<String>,
    model_profile_id: String,
    thinking_level: String,
    #[cfg_attr(test, ts(type = "Record<string, string>"))]
    run_options: BTreeMap<String, String>,
}

impl ComposerModelSelection {
    fn validate(&self) -> Result<(), CommandError> {
        text(&self.model_profile_id, 512, false)?;
        if let Some(provider) = &self.plan_provider {
            if provider != crate::providers::unknown::profile_provider(&self.model_profile_id) {
                return Err(CommandError::invalid(
                    "subscription does not match selected model",
                ));
            }
        }
        text(&self.thinking_level, 128, true)?;
        if self.run_options.len() > 32 {
            return Err(CommandError::invalid("too many composer model options"));
        }
        for (key, value) in &self.run_options {
            text(key, 128, false)?;
            text(value, 256, true)?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComposerModelRead {
    /// Null reads the last model sent from any Chat on this profile.
    chat: Option<DraftIdentity>,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ComposerModelWrite {
    Set {
        chat: DraftIdentity,
        selection: Option<ComposerModelSelection>,
        #[serde(rename = "lastSent")]
        last_sent: Option<Box<ComposerModelSelection>>,
    },
    Reset {
        #[serde(rename = "loupistId")]
        loupist_id: Option<String>,
    },
}

fn initialize(db: &Connection) -> StoreResult<()> {
    initialize_in(db, "main")
}

fn initialize_in(db: &Connection, schema: &str) -> StoreResult<()> {
    db.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {schema}.composer_model_selections (
            loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL,
            data_json TEXT NOT NULL,
            PRIMARY KEY(loupist_id, thread_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS {schema}.composer_model_seeds (
            seed_id TEXT PRIMARY KEY,
            loupist_id TEXT NOT NULL REFERENCES loupist_profiles(id) ON DELETE CASCADE,
            data_json TEXT NOT NULL,
            UNIQUE(loupist_id, data_json)
        ) STRICT;"
    ))?;
    Ok(())
}

fn validate_chat(chat: &DraftIdentity) -> Result<(), CommandError> {
    text(&chat.loupist_id, 256, false)?;
    text(&chat.thread_id, 256, false)?;
    if chat.thread_id == "__empty-chat__" {
        return Err(CommandError::invalid("a composer model needs a saved Chat"));
    }
    Ok(())
}

#[tauri::command(async)]
pub(crate) fn chat_composer_model_read(
    request: ComposerModelRead,
    state: State<'_, AppState>,
) -> Result<Option<ComposerModelSelection>, CommandError> {
    read(&state, request.chat)
}

pub(crate) fn read(
    state: &AppState,
    chat: Option<DraftIdentity>,
) -> Result<Option<ComposerModelSelection>, CommandError> {
    let Some(chat) = chat else {
        let db = state.store.lock().map_err(map_store)?;
        return store::last_composer_model(&db).map_err(map_store);
    };
    validate_chat(&chat)?;
    state.ensure_loupist_available(&chat.loupist_id)?;
    with_draft_chat(state, &chat, |db, folder| {
        effective_selection(db, folder.unwrap_or(db), &chat).map_err(map_store)
    })
}

fn effective_selection(
    catalog: &Connection,
    folder: &Connection,
    chat: &DraftIdentity,
) -> StoreResult<Option<ComposerModelSelection>> {
    if let Some(choice) = read_selection(catalog, &chat.loupist_id, &chat.thread_id)? {
        return Ok(serde_json::from_str(&choice)?);
    }
    // The folder stores only an opaque key. Another installation cannot import
    // a local preference by opening a copy of the folder.
    let seed: Option<String> = folder
        .query_row(
            "SELECT json_extract(data_json, '$.composer_seed') FROM chat_handoffs
         WHERE loupist_id=?1 AND chat_id=?2",
            [&chat.loupist_id, &chat.thread_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let Some(seed) = seed else { return Ok(None) };
    let raw: Option<String> = catalog
        .query_row(
            "SELECT data_json FROM composer_model_seeds WHERE loupist_id=?1 AND seed_id=?2",
            [&chat.loupist_id, &seed],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw.as_deref().map(serde_json::from_str).transpose()?)
}

fn read_selection(
    db: &Connection,
    loupist_id: &str,
    thread_id: &str,
) -> StoreResult<Option<String>> {
    initialize(db)?;
    Ok(db
        .query_row(
            "SELECT data_json FROM composer_model_selections WHERE loupist_id=?1 AND thread_id=?2",
            [loupist_id, thread_id],
            |row| row.get(0),
        )
        .optional()?)
}

pub(crate) fn for_bot_request(
    state: &AppState,
    loupist_id: &str,
    requested_model: &str,
    model: &crate::providers::catalog::ExecutionModelLock,
) -> Result<Option<ComposerModelSelection>, CommandError> {
    if crate::providers::auto::uses_default(requested_model) || requested_model != model.profile_id
    {
        return Ok(None);
    }
    let db = state.store.lock().map_err(map_store)?;
    let choice = read_selection(
        &db,
        loupist_id,
        &crate::chat::home::home_thread_id(loupist_id),
    )
    .map_err(map_store)?;
    let Some(choice) = choice else {
        return Ok(None);
    };
    let choice: Option<ComposerModelSelection> =
        serde_json::from_str(&choice).map_err(|error| map_store(error.into()))?;
    Ok(choice.filter(|selection| {
        selection.model_profile_id == requested_model
            && (selection.thinking_level.is_empty()
                || selection.thinking_level == model.thinking_level)
            && selection
                .run_options
                .iter()
                .all(|(key, value)| model.run_options.get(key) == Some(value))
    }))
}

/// Publish all child references in their creation transaction. A crash before
/// commit can leave a reusable profile seed, but no partially inherited batch.
pub(crate) fn inherit(
    state: &AppState,
    folder: &rusqlite::Transaction<'_>,
    loupist_id: &str,
    children: &[String],
    selection: &ComposerModelSelection,
    catalog_schema: Option<&str>,
) -> StoreResult<()> {
    let store_seed = |db: &Connection, schema: &str| -> StoreResult<String> {
        initialize_in(db, schema)?;
        let data = serde_json::to_string(selection)?;
        db.execute(
            &format!("INSERT INTO {schema}.composer_model_seeds VALUES (lower(hex(randomblob(16))),?1,?2)
             ON CONFLICT(loupist_id,data_json) DO NOTHING"),
            params![loupist_id, data],
        )?;
        Ok(db.query_row(
            &format!("SELECT seed_id FROM {schema}.composer_model_seeds WHERE loupist_id=?1 AND data_json=?2"),
            params![loupist_id, data],
            |row| row.get(0),
        )?)
    };
    let seed = store::bounded_chat_save(|| {
        let write = || {
            if let Some(schema) = catalog_schema {
                store_seed(folder, schema)
            } else if state.store.is_folder_catalog() {
                let db = state.store.lock()?;
                store_seed(&db, "main")
            } else {
                store_seed(folder, "main")
            }
        };
        let mut result = write();
        for pause in [25, 100, 250] {
            if !matches!(&result, Err(store::StoreError::Sqlite(error)) if crate::commands::knowledge::sqlite_is_busy(error))
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(pause));
            result = write();
        }
        result
    })?;
    for child in children {
        let wrote = folder.execute(
            "UPDATE chat_handoffs SET data_json=json_set(data_json,'$.composer_seed',?3)
             WHERE loupist_id=?1 AND chat_id=?2",
            params![loupist_id, child, seed],
        )?;
        if wrote != 1 {
            return Err(store::StoreError::Conflict(
                "Missing research session for composer inheritance",
            ));
        }
    }
    Ok(())
}

#[tauri::command(async)]
pub(crate) fn chat_composer_model_write(
    request: ComposerModelWrite,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    write(&state, request)
}

pub(crate) fn write(state: &AppState, request: ComposerModelWrite) -> Result<(), CommandError> {
    match request {
        ComposerModelWrite::Set {
            chat,
            selection,
            last_sent,
        } => {
            validate_chat(&chat)?;
            let last_sent = last_sent.as_deref();
            for value in selection.iter().chain(last_sent) {
                value.validate()?;
            }
            state.ensure_loupist_available(&chat.loupist_id)?;
            with_draft_chat(state, &chat, |db, _| {
                set(db, &chat, selection.as_ref(), last_sent).map_err(map_store)
            })
        }
        ComposerModelWrite::Reset { loupist_id } => {
            if let Some(id) = &loupist_id {
                text(id, 256, false)?;
            }
            let mut db = state.store.lock().map_err(map_store)?;
            reset(&mut db, loupist_id.as_deref()).map_err(map_store)
        }
    }
}

fn set(
    db: &mut Connection,
    chat: &DraftIdentity,
    selection: Option<&ComposerModelSelection>,
    last_sent: Option<&ComposerModelSelection>,
) -> StoreResult<()> {
    let tx = db.transaction()?;
    initialize(&tx)?;
    // JSON null is an explicit return to Default and supersedes any inherited seed.
    tx.execute(
        "INSERT INTO composer_model_selections VALUES (?1,?2,?3)
         ON CONFLICT(loupist_id,thread_id) DO UPDATE SET data_json=excluded.data_json",
        params![
            chat.loupist_id,
            chat.thread_id,
            serde_json::to_string(&selection)?
        ],
    )?;
    if let Some(last_sent) = last_sent {
        store::put_last_composer_model(&tx, Some(last_sent))?;
    }
    tx.commit()?;
    Ok(())
}

fn reset(db: &mut Connection, loupist_id: Option<&str>) -> StoreResult<()> {
    let tx = db.transaction()?;
    initialize(&tx)?;
    if let Some(id) = loupist_id {
        tx.execute(
            "DELETE FROM composer_model_selections WHERE loupist_id=?1",
            [id],
        )?;
        tx.execute("DELETE FROM composer_model_seeds WHERE loupist_id=?1", [id])?;
    } else {
        tx.execute("DELETE FROM composer_model_selections", [])?;
        tx.execute("DELETE FROM composer_model_seeds", [])?;
    }
    store::put_last_composer_model(&tx, None)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_fixtures::{chat_session, create_folder_loupist};

    #[test]
    fn sibling_composer_model_inheritance_retries_a_busy_catalog_and_is_atomic_across_restart() {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_folder_test(temp.path().join("profile"));
        create_folder_loupist(&state.store, "loupist", &temp.path().join("workspace"));
        let mut home = chat_session(&crate::chat::home::home_thread_id("loupist"), "loupist");
        home.messages.push(crate::test_fixtures::chat_message(
            "request",
            crate::domain::ChatRole::User,
            "Research both questions.",
        ));
        state.store.create_chat(&home).unwrap();
        let create_children = |tx: &rusqlite::Transaction<'_>| {
            ["first", "second"].map(|key| {
                crate::chat::handoff::commit_bot(
                    tx,
                    "loupist",
                    &crate::chat::handoff::staged_fixture(key),
                    (&home.id, "request"),
                    &Default::default(),
                    1,
                )
                .unwrap()
                .0
                .chat_id
            })
        };
        let mut folder = state.store.lock_loupist("loupist").unwrap();
        let catalog = Connection::open(state.store.database_path().unwrap()).unwrap();
        {
            let mut db = state.store.lock().unwrap();
            initialize(&db).unwrap();
            // Upgrading a read transaction while another writer holds the lock
            // returns SQLITE_BUSY. Release that writer only when inherit retries.
            db.execute_batch("BEGIN; SELECT count(*) FROM composer_model_seeds")
                .unwrap();
            catalog.execute_batch("BEGIN IMMEDIATE").unwrap();
            let mut inserts = 0;
            db.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(
                    ctx.action,
                    AuthAction::Insert {
                        table_name: "composer_model_seeds"
                    }
                ) {
                    inserts += 1;
                    if inserts == 2 {
                        catalog.execute_batch("ROLLBACK").unwrap();
                    }
                }
                Authorization::Allow
            }))
            .unwrap();
        }

        let selection = ComposerModelSelection {
            plan_provider: None,
            model_profile_id: "google-antigravity/fixture-gemini".into(),
            thinking_level: "xhigh".into(),
            run_options: BTreeMap::new(),
        };
        // The second child's write fails after the first reference is staged.
        folder.execute_batch("CREATE TEMP TRIGGER interrupt_second_child BEFORE UPDATE ON chat_handoffs
            WHEN EXISTS(SELECT 1 FROM chat_handoffs WHERE json_extract(data_json,'$.composer_seed') IS NOT NULL)
            BEGIN SELECT RAISE(ABORT,'interrupted'); END;").unwrap();
        let tx = folder.transaction().unwrap();
        let interrupted = create_children(&tx);
        let error = inherit(&state, &tx, "loupist", &interrupted, &selection, None).unwrap_err();
        assert!(matches!(
            error,
            store::StoreError::Sqlite(rusqlite::Error::SqliteFailure(_, Some(message)))
                if message == "interrupted"
        ));
        drop(tx);
        state.store.lock().unwrap().execute_batch("COMMIT").unwrap();
        drop(folder);
        state.close_for_restart_test();
        let state = AppState::for_folder_test(temp.path().join("profile"));
        let choice = |state: &AppState, child: &str| {
            read(
                state,
                Some(DraftIdentity {
                    loupist_id: "loupist".into(),
                    thread_id: child.into(),
                }),
            )
            .unwrap()
        };
        for child in &interrupted {
            assert!(state
                .store
                .get_chat_in_loupist("loupist", child)
                .unwrap()
                .is_none());
        }
        let mut folder = state.store.lock_loupist("loupist").unwrap();
        let tx = folder.transaction().unwrap();
        let children = create_children(&tx);
        inherit(&state, &tx, "loupist", &children, &selection, None).unwrap();
        tx.commit().unwrap();
        drop(folder);
        state.close_for_restart_test();
        let reopened = AppState::for_folder_test(temp.path().join("profile"));
        for child in &children {
            assert_eq!(choice(&reopened, child), Some(selection.clone()));
        }
        let identity = DraftIdentity {
            loupist_id: "loupist".into(),
            thread_id: children[0].clone(),
        };
        write(
            &reopened,
            ComposerModelWrite::Set {
                chat: identity,
                selection: None,
                last_sent: None,
            },
        )
        .unwrap();
        assert_eq!(choice(&reopened, &children[0]), None);
        assert_eq!(choice(&reopened, &children[1]), Some(selection));
        write(
            &reopened,
            ComposerModelWrite::Reset {
                loupist_id: Some("loupist".into()),
            },
        )
        .unwrap();
        assert_eq!(choice(&reopened, &children[1]), None);
    }

    #[test]
    fn composer_model_choices_survive_reopen_and_default_clears_the_choice() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path().join("profile");
        let workspace = temp.path().join("workspace");
        let state = AppState::for_folder_test(profile.clone());
        create_folder_loupist(&state.store, "loupist", &workspace);
        for thread in ["chat-a", "chat-b"] {
            state
                .store
                .create_chat(&chat_session(thread, "loupist"))
                .unwrap();
        }
        let identity = |thread: &str| DraftIdentity {
            loupist_id: "loupist".into(),
            thread_id: thread.into(),
        };
        let first = ComposerModelSelection {
            plan_provider: None,
            model_profile_id: "model-a".into(),
            thinking_level: "high".into(),
            run_options: BTreeMap::from([("performance".into(), "fast".into())]),
        };
        let second = ComposerModelSelection {
            plan_provider: None,
            model_profile_id: "google-antigravity/fixture-gemini".into(),
            thinking_level: "low".into(),
            run_options: BTreeMap::new(),
        };
        assert_eq!(read(&state, Some(identity("chat-a"))).unwrap(), None);
        let choose =
            |state: &AppState, thread, selection, last_sent: Option<ComposerModelSelection>| {
                write(
                    state,
                    ComposerModelWrite::Set {
                        chat: identity(thread),
                        selection,
                        last_sent: last_sent.map(Box::new),
                    },
                )
            };
        choose(&state, "chat-a", Some(first.clone()), None).unwrap();
        choose(&state, "chat-b", Some(second.clone()), Some(second.clone())).unwrap();
        assert!(choose(&state, "missing", Some(first.clone()), Some(first.clone())).is_err());
        drop(state);

        let reopened = AppState::for_folder_test(profile);
        assert_eq!(
            read(&reopened, Some(identity("chat-a"))).unwrap(),
            Some(first.clone())
        );
        assert_eq!(
            read(&reopened, Some(identity("chat-b"))).unwrap(),
            Some(second.clone())
        );
        assert_eq!(
            read(&reopened, Some(identity("chat-a"))).unwrap(),
            Some(first)
        );
        assert_eq!(read(&reopened, None).unwrap(), Some(second.clone()));
        choose(&reopened, "chat-a", None, Some(second.clone())).unwrap();
        assert_eq!(read(&reopened, Some(identity("chat-a"))).unwrap(), None);
        assert_eq!(
            read(&reopened, Some(identity("chat-b"))).unwrap(),
            Some(second)
        );
        write(
            &reopened,
            ComposerModelWrite::Reset {
                loupist_id: Some("loupist".into()),
            },
        )
        .unwrap();
        assert_eq!(read(&reopened, Some(identity("chat-b"))).unwrap(), None);
        assert_eq!(read(&reopened, None).unwrap(), None);
    }
}
