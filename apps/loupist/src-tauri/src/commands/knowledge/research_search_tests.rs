use super::*;

#[test]
fn library_note_search_applies_its_page_limit_after_excluding_journal_entries() {
    let directory = tempfile::tempdir().unwrap();
    let state = AppState::for_test(directory.path().join("app"));
    let loupist = "loupist-a";
    state
        .store
        .create_loupist(&crate::test_fixtures::loupist_profile(loupist))
        .unwrap();

    let (note_id, newest_journal_id) = with_loupist_knowledge(&state, loupist, |tx, blobs| {
        let write = crate::knowledge::KnowledgeWrite::bind(tx, blobs);
        let mut note_id = String::new();
        let mut newest_journal_id = String::new();
        for index in 1..=41 {
            let chat_id = format!("notes-chat-{index}");
            write.open_turn(crate::knowledge::OpenTurn {
                loupist_id: loupist.into(),
                chat_session_id: chat_id.clone(),
                turn_id: chat_id.clone(),
                at_ms: index,
            })?;
            let note = write.save_research(crate::knowledge::SaveResearch {
                loupist_id: loupist.into(),
                turn_id: chat_id,
                at_ms: index,
                observations: String::new(),
                interpretation: String::new(),
                assumptions: String::new(),
                evaluation: String::new(),
                journal: None,
                note_inputs: None,
                working_note: Some(crate::knowledge::WorkingNoteDraft {
                    title: if index == 1 {
                        "Northwind note".into()
                    } else {
                        format!("Routine note {index}")
                    },
                    markdown: "Research findings".into(),
                    change_summary: "Saved note".into(),
                    expected_research_id: None,
                }),
            })?;
            if index == 1 {
                note_id = note.research_id;
            }
            newest_journal_id = crate::knowledge::journal::create(
                tx,
                loupist,
                crate::knowledge::journal::JournalInput {
                    judgment: format!("Northwind judgment {index}"),
                    reasoning: String::new(),
                    entities: Vec::new(),
                    check: None,
                    thesis: None,
                },
                100 + index,
            )?
            .journal_id;
        }
        Ok((note_id, newest_journal_id))
    })
    .unwrap();

    let search = |query: serde_json::Value| {
        research_search(&state, serde_json::from_value(query).unwrap())
            .unwrap()
            .records
    };
    let notes =
        search(serde_json::json!({"loupistId": loupist, "query": "Northwind", "notesOnly": true}));
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, note_id);
    assert!(notes[0].journal.is_none());

    let recent = search(serde_json::json!({"loupistId": loupist, "notesOnly": true}));
    assert_eq!(recent.len(), 40);
    assert_eq!(recent[0].title, "Routine note 41");
    assert!(recent
        .iter()
        .all(|record| record.journal.is_none() && record.id != note_id));

    let ordinary = search(serde_json::json!({"loupistId": loupist, "query": "Northwind"}));
    assert_eq!(ordinary.len(), 40);
    assert_eq!(ordinary[0].id, newest_journal_id);
    assert!(ordinary.iter().all(|record| record.journal.is_some()));
    let mixed = search(serde_json::json!({
        "loupistId": loupist, "query": "Northwind", "notesOnly": false
    }));
    assert!(mixed
        .iter()
        .map(|record| &record.id)
        .eq(ordinary.iter().map(|record| &record.id)));
    let intersection = search(serde_json::json!({
        "loupistId": loupist, "query": "Northwind", "claimId": "claim-a", "notesOnly": true
    }));
    assert!(intersection.is_empty());
}
