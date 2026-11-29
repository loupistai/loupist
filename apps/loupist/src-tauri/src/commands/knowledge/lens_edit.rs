//! `lens_section_edit`: the user writes a Lens section in their own words.
//! Only the bridge reaches it; no agent tool or Python call can.
use super::*;

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LensSectionEditRequest {
    pub loupist_id: String,
    pub record_id: String,
    pub section_key: String,
    pub markdown: String,
    /// The references the user keeps, each one the section cites; absent keeps all.
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub refs: Option<Vec<crate::knowledge::lens_page::BasisRef>>,
    /// The page's `revisionId` the user edited; a later one refuses as a conflict.
    pub revision: String,
}

#[tauri::command(async)]
pub fn lens_section_edit(
    state: State<'_, AppState>,
    request: LensSectionEditRequest,
) -> Result<(), CommandError> {
    edit(&state, request)
}

fn edit(state: &AppState, request: LensSectionEditRequest) -> Result<(), CommandError> {
    let _activity = admit_mutation(state, &request.loupist_id)?;
    with_loupist_knowledge(state, &request.loupist_id, |tx, blobs| {
        crate::knowledge::KnowledgeWrite::bind(tx, blobs).edit_lens_section(
            &request.loupist_id,
            &crate::knowledge::lens_page::SectionEdit {
                record_id: request.record_id,
                section_key: request.section_key,
                markdown: request.markdown,
                refs: request.refs,
                revision: request.revision,
            },
            crate::commands::now_ms(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::CommandErrorCode;
    use crate::commands::tests::{profile, seed_profile};
    use crate::knowledge::lens_page::{Basis, BasisRef, LensOp, PageDelta, PageKind, PageTarget};
    use crate::knowledge::lens_page::{FilingOrigin, SectionKey};
    use crate::knowledge::KnowledgeStore;

    const COMMAND: &str = "lens_section_edit";

    fn seeded() -> (tempfile::TempDir, AppState, String, String) {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::for_test(temp.path().join("app"));
        let workspace = temp.path().join("loupist");
        std::fs::create_dir_all(&workspace).unwrap();
        seed_profile(state.store.as_ref(), &profile("loupist-a", &workspace, 1));
        let store = KnowledgeStore::for_loupist(state.store.clone(), "loupist-a").unwrap();
        let filed = store
            .transact(|write| {
                write.file(
                    "loupist-a",
                    &FilingOrigin::Turn {
                        chat_id: "chat-1".into(),
                        message_id: "reply-1".into(),
                        user_message_id: Some("user-1".into()),
                        unattended: false,
                    },
                    vec![PageDelta {
                        target: PageTarget::Create {
                            kind: PageKind::Subject,
                            title: "Ferroluz Componentes".into(),
                            anchors: vec![],
                        },
                        ops: vec![
                            LensOp::Summary {
                                text: "Componentes de Monterrey.".into(),
                            },
                            LensOp::Put {
                                key: SectionKey::new("facts").unwrap(),
                                heading: "Facts".into(),
                                markdown: "Ventas de 2025 en pesos mexicanos.".into(),
                                basis: Basis {
                                    refs: vec![BasisRef::UserSaid {
                                        message_id: "user-1".into(),
                                    }],
                                    uncertainty: None,
                                },
                                expected: None,
                            },
                        ],
                    }],
                    10,
                )
            })
            .unwrap();
        let record_id = filed[0].record_id.clone();
        let revision = filed[0].revision_id.clone();
        (temp, state, record_id, revision)
    }

    fn request(record_id: &str, revision: &str, markdown: &str) -> LensSectionEditRequest {
        LensSectionEditRequest {
            loupist_id: "loupist-a".into(),
            record_id: record_id.into(),
            section_key: "facts".into(),
            markdown: markdown.into(),
            refs: None,
            revision: revision.into(),
        }
    }

    #[test]
    fn the_command_files_the_users_text_and_refuses_a_stale_revision_as_a_conflict() {
        let (_temp, state, record_id, revision) = seeded();
        edit(&state, request(&record_id, &revision, "Ventas revisadas.")).unwrap();
        let page = with_loupist_knowledge(&state, "loupist-a", |tx, blobs| {
            crate::knowledge::KnowledgeWrite::bind(tx, blobs).read_page("loupist-a", &record_id)
        })
        .unwrap();
        let section = &page.body.sections()[0];
        assert_eq!(section.markdown, "Ventas revisadas.");
        assert!(section.user_edited.is_some());
        let error = edit(&state, request(&record_id, &revision, "Otra vez.")).unwrap_err();
        assert_eq!(error.code, CommandErrorCode::Conflict);
    }

    #[test]
    fn the_request_refuses_unknown_fields_and_reads_refs_as_optional() {
        let parsed: LensSectionEditRequest = serde_json::from_value(serde_json::json!({
            "loupistId": "loupist-a", "recordId": "rec_1", "sectionKey": "facts",
            "markdown": "x", "revision": "rev_1",
            "refs": [{"kind": "said", "messageId": "m-1"}],
        }))
        .unwrap();
        assert_eq!(parsed.refs.unwrap().len(), 1);
        assert!(
            serde_json::from_value::<LensSectionEditRequest>(serde_json::json!({
                "loupistId": "loupist-a", "recordId": "rec_1", "sectionKey": "facts",
                "markdown": "x", "revision": "rev_1", "origin": "loupist",
            }))
            .is_err()
        );
    }

    /// The edit is the user's alone: no catalog tool, broker method or Python
    /// route names the command, and no code an agent turn runs calls its writer.
    #[test]
    fn no_agent_tool_or_python_call_reaches_the_section_edit() {
        let catalog: serde_json::Value =
            serde_json::from_str(include_str!("../../../../agent/tool-catalog.json")).unwrap();
        for tool in catalog["tools"].as_array().unwrap() {
            let text = tool.to_string();
            assert!(
                !text.contains(COMMAND) && !text.contains("section_edit"),
                "{}",
                tool["name"]
            );
        }
        for route in [
            COMMAND,
            "lens.section_edit",
            "lens_section_edit",
            "section_edit",
        ] {
            assert!(
                serde_json::from_value::<crate::broker::ToolMethod>(serde_json::json!(route))
                    .is_err(),
                "{route}"
            );
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![
            root.join("broker"),
            root.join("broker.rs"),
            root.join("commands/tool_executor"),
            root.join("commands/tool_executor.rs"),
            root.join("python_run"),
            root.join("agent_harness"),
            root.join("agent_harness.rs"),
        ];
        while let Some(path) = stack.pop() {
            if path.is_dir() {
                stack.extend(std::fs::read_dir(&path).unwrap().map(|e| e.unwrap().path()));
            } else if path.extension().is_some_and(|ext| ext == "rs")
                // Test fixtures may seed a user edit; the scan covers what runs.
                && !path.to_string_lossy().contains("tests")
            {
                let source = std::fs::read_to_string(&path).unwrap();
                assert!(
                    !source.contains("edit_lens_section") && !source.contains(COMMAND),
                    "{}",
                    path.display()
                );
            }
        }
    }
}
