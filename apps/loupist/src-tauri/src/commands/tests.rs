use std::{fs, path::Path, sync::Arc};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use tauri::ipc::Channel;

use super::*;
use super::{
    attachments::*,
    chat_runtime::chat_send,
    loupist::{create_folder_loupist, delete_loupist_inner},
};
use crate::{
    agent_harness,
    domain::{ChatAttachment, ChatMessage, ChatMessageStatus, ChatRole, ChatSession},
    runs::coordinator::{RunKind, RunTarget},
    util::sha256,
    web::browser::validated_http_url as validated_external_url,
};

mod artifact_revise;
mod bot_memory;
pub(super) mod chat_behavior;
mod connection_setup;
mod contracts;
mod home_links;
mod home_thread;
mod home_vocabulary;
mod loupist;
mod loupist_setup;
mod main_thread;
mod research_handoff;
mod run_session_release;
mod scheduled_sessions;
mod support;

pub(super) use support::{chat, initialized_workspace, profile, seed_profile};

#[test]
fn harness_contract_invalid_store_requests_hide_private_details() {
    let error = map_store(crate::store::StoreError::Invalid(
        "/private/app-data/database.sqlite: api_key=fixture-secret".into(),
    ));
    assert_eq!(error.code, "invalid_request");
    assert_eq!(error.message, "Check the request fields and try again.");
    assert!(error.detail.is_none());
    let body = serde_json::to_string(&error).unwrap();
    for hidden in [
        "/private/app-data",
        "fixture-secret",
        "Local data could not be read",
        "restarting Loupist",
    ] {
        assert!(!body.contains(hidden), "{body}");
    }
}

#[test]
fn harness_contract_map_store_keeps_typed_validation_and_storage_failures_distinct() {
    use crate::store::StoreError;
    let error = map_store(StoreError::InvalidField {
        field: "scope.connections",
        repair: "Use a valid connection ID.",
    });
    assert_eq!(error.code, "invalid_request");
    assert_eq!(error.detail.unwrap()["field"], "scope.connections");
    assert_eq!(error.message, "Use a valid connection ID.");

    for (error, code) in [
        (
            StoreError::Conflict("Read the current revision"),
            "conflict",
        ),
        (StoreError::ChatSaveDeadline, "store_busy"),
        (
            StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows),
            "not_found",
        ),
    ] {
        let error = map_store(error);
        assert_eq!(error.code, code);
        assert!(!error.message.contains("restarting Loupist"));
    }

    let private = "/private/app-data/database.sqlite: api_key=fixture-secret";
    for error in [
        StoreError::Upgrade(private.into()),
        StoreError::PrivateStorage(std::io::Error::other(private).into()),
        StoreError::Json(serde_json::Error::io(std::io::Error::other(private))),
    ] {
        let error = map_store(error);
        assert_eq!(error.code, "internal");
        assert_eq!(error.message, "Could not access saved data.");
        assert!(error.detail.is_none());
    }
}

#[test]
fn sqlite_store_errors_log_details_only_to_host_stderr() {
    const CHILD_ENV: &str = "LOUPIST_TEST_SQLITE_STORE_ERROR_LOG";
    const DETAIL: &str = "host_only_sqlite_column";
    if std::env::var_os(CHILD_ENV).is_some() {
        let error = map_store(crate::store::StoreError::Sqlite(
            rusqlite::Error::InvalidColumnName(DETAIL.into()),
        ));
        assert_eq!(error.code, "internal");
        assert_eq!(error.message, "Could not access saved data.");
        return;
    }
    // Capture the host's stderr without changing process-global log or fd state
    // in the other concurrently running tests.
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "commands::tests::sqlite_store_errors_log_details_only_to_host_stderr",
            "--nocapture",
        ])
        .env(CHILD_ENV, "1")
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stderr).contains(DETAIL));
}

#[test]
fn chat_connector_authority_seal_is_order_independent_and_tracks_credential_revisions() {
    use crate::marketplace::connector_config::ConnectorConfigRevision;

    let mut first = ChatConnectorAuthoritySeal {
        version: CHAT_CONNECTOR_AUTHORITY_SEAL_VERSION,
        bindings: vec![
            ChatConnectorBindingSeal {
                entry_id: "zeta.connector".into(),
                enabled: true,
                execute: true,
                updated_at_ms: 20,
            },
            ChatConnectorBindingSeal {
                entry_id: "alpha.connector".into(),
                enabled: false,
                execute: false,
                updated_at_ms: 10,
            },
        ],
        connectors: vec![
            ChatConnectorSeal {
                entry_id: "zeta.connector".into(),
                config_revision: ConnectorConfigRevision::Revision(
                    "11111111-1111-4111-8111-111111111111".into(),
                ),
                active_credential_revision: Some("22222222-2222-4222-8222-222222222222".into()),
            },
            ChatConnectorSeal {
                entry_id: "alpha.connector".into(),
                config_revision: ConnectorConfigRevision::Absent,
                active_credential_revision: None,
            },
        ],
    };
    let mut reordered = ChatConnectorAuthoritySeal {
        version: CHAT_CONNECTOR_AUTHORITY_SEAL_VERSION,
        bindings: first.bindings.iter().cloned().rev().collect(),
        connectors: first.connectors.iter().cloned().rev().collect(),
    };
    canonicalize_chat_connector_authority_seal(&mut first);
    canonicalize_chat_connector_authority_seal(&mut reordered);
    assert_eq!(
        chat_connector_authority_sha256(&first).unwrap(),
        chat_connector_authority_sha256(&reordered).unwrap(),
    );

    reordered.connectors[1].active_credential_revision =
        Some("33333333-3333-4333-8333-333333333333".into());
    assert_ne!(
        chat_connector_authority_sha256(&first).unwrap(),
        chat_connector_authority_sha256(&reordered).unwrap(),
    );
}
