use super::*;
use crate::commands::chat_runtime::saves;
use futures_util::FutureExt;

const LARGE_SOURCES: usize = 8;
const SOURCE_COUNT: usize = LARGE_SOURCES + 1;

async fn stage_large_inputs(fixture: &PendingMemoryFixture) {
    fixture.enable_graph_capture();
    fixture.stage_source().await;
    let mut sources = fixture.executor.capture.staged_sources.lock().await;
    let exemplar = sources[0].clone();
    for index in 0..LARGE_SOURCES {
        let mut source = exemplar.clone();
        source.source_class = knowledge::SourceClass::PublisherDocument;
        source.authorship = knowledge::Authorship::Publisher;
        source.provided = None;
        source.request_ref = format!("save-large-{index}");
        source.result_ref = format!("result-large-{index}");
        source.document_id = format!("report-{index}");
        source.title = format!("Capacity report {index}");
        source.origin = format!("https://example.test/report/{index}");
        source.provider_identity = "example".into();
        // 63 MiB in total, including seven exact 8 MiB originals. Each digest is unique.
        let mib = if index + 1 == LARGE_SOURCES { 7 } else { 8 };
        source.bytes = vec![b'A' + index as u8; mib << 20].into();
        sources.push(source);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_source_save_during_deep_turn() {
    for replay in [false, true] {
        let fixture = PendingMemoryFixture::new(MATERIAL);
        stage_large_inputs(&fixture).await;
        let state = &fixture.executor.state;
        let owner = &fixture.chat.loupist_id;
        let reply = if replay {
            fixture.pending_checkpoint().await
        } else {
            "settled-reply".into()
        };
        let reader_chat = crate::commands::tests::chat("research-peer", owner, now_ms());
        state.store.create_chat(&reader_chat).unwrap();
        let (control, _) = chat_control_channel();
        let lease = state
            .register_chat_run(
                "deep-reader".into(),
                owner.clone(),
                reader_chat.id.clone(),
                control,
            )
            .unwrap();
        let mut capture = ToolCapture::for_chat("peer-answer".into());
        capture.chat_run_id = Some("deep-reader".into());
        capture.bound_chat_id = Some(reader_chat.id.clone());
        let mut reader = fixture.executor.clone();
        reader.capture = Arc::new(capture);
        let mut policy = fixture.policy.clone();
        policy.session_id = reader_chat.id;
        let timings = crate::pending_crash_probe::measure(&state.store);
        let observer = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let read =
                || reader.execute(&policy, ToolMethod::LensSearch, json!({"query":"capacity"}));
            let phase = |name| {
                let sample = timings.recv_timeout(Duration::from_secs(120)).unwrap();
                assert_eq!(name, sample.phase);
                sample
            };
            let start = phase("prepare").at;
            runtime.block_on(read()).unwrap();
            let prepared = phase("prepared").at;
            let grant = phase("writer");
            let granted = grant.at;
            let entering = Instant::now();
            runtime.block_on(async {
                let mut pending = read();
                assert!(pending.as_mut().now_or_never().is_none());
                grant.reader_started.unwrap().send(()).unwrap();
                pending.await.unwrap();
            });
            let reader_wait = entering.elapsed();
            let finished = phase("writer_done").at;
            runtime.block_on(read()).unwrap();
            assert!(prepared.duration_since(start) >= Duration::from_secs(31));
            assert!(reader_wait < Duration::from_secs(30));
            assert!(finished.duration_since(granted) < Duration::from_secs(30));
            drop(lease);
            eprintln!("large_source_save replay={replay} prep_ms={} queue_ms={} exclusive_ms={} reader_ms={} sources={SOURCE_COUNT}", prepared.duration_since(start).as_millis(), granted.duration_since(prepared).as_millis(), finished.duration_since(granted).as_millis(),reader_wait.as_millis());
        });
        if replay {
            let request = crate::commands::types::ChatSaveRequest {
                loupist_id: owner.clone(),
                thread_id: fixture.chat.id.clone(),
                message_id: reply.clone(),
            };
            saves::save_again(state, &request).unwrap();
            saves::run_due(state, owner, now_ms()).await.unwrap();
        } else {
            commit_test_reply(
                state,
                &fixture.chat,
                &fixture.executor.capture,
                "Here are the reports.",
                None::<fn()>,
            )
            .await;
        }
        observer.join().unwrap();
        let chat = state
            .store
            .get_chat_in_loupist(owner, &fixture.chat.id)
            .unwrap()
            .unwrap();
        let landed = chat
            .messages
            .iter()
            .find(|m| m.id == reply)
            .unwrap()
            .memory_update
            .as_ref()
            .unwrap();
        assert_eq!(
            landed.changes.iter().filter(|c| c.kind == "Source").count(),
            SOURCE_COUNT
        );
        let db = state.store.lock_loupist(owner).unwrap();
        let jobs: i64 = db
            .query_row(
                "SELECT count(*) FROM knowledge_graph_outbox WHERE loupist_id=?1",
                [owner],
                |r| r.get(0),
            )
            .unwrap();
        // World extraction admits the short notice. The 1 MB graph text limit
        // leaves the eight full-length Sources available in Memory.
        assert_eq!(jobs, 1);
    }
}
