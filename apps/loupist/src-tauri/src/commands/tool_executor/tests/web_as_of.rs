use super::*;
use crate::web::script;

fn article(metadata: &str) -> String {
    format!(
        "<html><head><title>Issuer correction</title>{metadata}</head><body><article>\
         <h1>Issuer correction</h1><p>Corrected quarterly operating profit is USD 4 million, \
         replacing the previous USD 5 million. Consolidated revenue remains USD 50 million. \
         The release covers the first quarter and does not provide a future profit forecast.</p>\
         </article></body></html>"
    )
}

#[tokio::test]
async fn web_as_of_admits_a_page_published_before_the_cutoff_only_after_acknowledgment() {
    let _script = script::install(vec![(
        "example.com/published-correction",
        vec![script::ok(
            "text/html",
            article(r#"<meta property="article:published_time" content="2026-04-25T09:00:00Z">"#),
        )],
    )]);
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor_for(&seeded_state(&temporary), Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let fetched = executor
        .execute_for_delivery(
            &policy,
            ToolMethod::WebFetch,
            json!({"url":"https://example.com/published-correction", "as_of":"2026-04-30"}),
            "accepted-fetch",
        )
        .await
        .unwrap();
    assert_eq!(fetched["published_at"], "2026-04-25T09:00:00+00:00");
    let result_ref = fetched["result_ref"].as_str().unwrap();
    assert!(executor.capture.run_result(result_ref).await.is_none());
    assert!(executor.capture.evidence_refs.lock().await.is_empty());
    executor
        .commit_delivery(&policy, "accepted-fetch")
        .await
        .unwrap();
    assert!(executor.capture.run_result(result_ref).await.is_some());
    assert_eq!(executor.capture.evidence_refs.lock().await.len(), 1);
    executor
        .execute(
            &policy,
            ToolMethod::SourceSave,
            json!({"result_ref":result_ref,"title":"Issuer correction","coverage":"included_full"}),
        )
        .await
        .unwrap();

    // The acknowledged snapshot still has to satisfy a tighter cutoff, without refetching.
    assert!(executor
        .execute(
            &policy,
            ToolMethod::WebFetch,
            json!({"source_id":fetched["source_id"], "as_of":"2026-04-24"}),
        )
        .await
        .is_err());
    assert_eq!(executor.capture.evidence_refs.lock().await.len(), 1);
    assert_eq!(script::requests().len(), 1);
}

#[tokio::test]
async fn web_as_of_rejects_undated_modified_only_and_future_pages_without_save_authority() {
    for (name, metadata) in [
        ("undated", ""),
        (
            "modified-only",
            r#"<meta property="article:modified_time" content="2026-04-25T09:00:00Z">"#,
        ),
        (
            "future",
            r#"<meta property="article:published_time" content="2026-05-01T09:00:00Z">"#,
        ),
    ] {
        let url = format!("https://example.com/as-of-{name}");
        let _script = script::install(vec![(
            &url,
            vec![script::ok("text/html", article(metadata))],
        )]);
        let temporary = tempfile::tempdir().unwrap();
        let executor = executor_for(&seeded_state(&temporary), Arc::new(ToolCapture::default()));
        let policy = policy(true, true);
        let result = executor
            .execute_for_delivery(
                &policy,
                ToolMethod::WebFetch,
                json!({"url":url, "as_of":"2026-04-30"}),
                "rejected-fetch",
            )
            .await;
        assert!(result.is_err(), "{name}: {result:?}");
        // Even an erroneous acknowledgment cannot confer evidence or save authority.
        executor
            .commit_delivery(&policy, "rejected-fetch")
            .await
            .unwrap();
        assert!(
            executor.capture.web_sources.lock().await.is_empty(),
            "{name}"
        );
        assert!(
            executor.capture.run_results.lock().await.results.is_empty(),
            "{name}"
        );
        assert!(
            executor.capture.evidence_refs.lock().await.is_empty(),
            "{name}"
        );
    }
}

#[tokio::test]
async fn web_as_of_rejects_a_readable_index_with_dated_entries_even_with_a_search_date() {
    let html = r#"<!doctype html><html><head><title>Publisher</title></head>
      <body><main><h1>Releases</h1><ul>
        <li><time itemprop="datePublished" datetime="2024-01-01">2024-01-01</time>
          <a href="/early">Earlier press release</a></li>
        <li><time itemprop="datePublished" datetime="2026-05-07">2026-05-07</time>
          <a href="/new">Latest annual earnings</a></li>
      </ul></main></body></html>"#;
    let url = "https://publisher.example/releases";
    let _script = script::install(vec![(
        url,
        vec![
            script::ok("text/html", html),
            script::ok("text/html", html),
            script::ok("text/html", html),
        ],
    )]);
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor_for(&seeded_state(&temporary), Arc::new(ToolCapture::default()));
    let policy = policy(true, true);

    let direct = executor
        .execute_for_delivery(
            &policy,
            ToolMethod::WebFetch,
            json!({"url":url, "as_of":"2025-12-31"}),
            "rejected-direct-index",
        )
        .await;
    assert!(direct.unwrap_err().to_string().contains("as_of_later"));
    executor
        .commit_delivery(&policy, "rejected-direct-index")
        .await
        .unwrap();
    assert!(executor.capture.web_sources.lock().await.is_empty());

    let mut source = crate::web::source_from_url(url).unwrap();
    source.published_at = Some("2024-01-01".into());
    let source_id = source.source_id.clone();
    executor
        .capture
        .web_sources
        .lock()
        .await
        .insert(source_id.clone(), source);
    let via_search = executor
        .execute_for_delivery(
            &policy,
            ToolMethod::WebFetch,
            json!({"source_id":source_id, "as_of":"2025-12-31"}),
            "rejected-search-index",
        )
        .await;
    assert!(via_search.unwrap_err().to_string().contains("as_of_later"));
    executor
        .commit_delivery(&policy, "rejected-search-index")
        .await
        .unwrap();
    assert!(executor.capture.run_results.lock().await.results.is_empty());
    assert!(executor.capture.evidence_refs.lock().await.is_empty());

    let index = executor
        .execute(
            &policy,
            ToolMethod::WebFetch,
            json!({"source_id":source_id}),
        )
        .await
        .unwrap();
    assert_eq!(index["extraction_method"], "readability");
    assert!(index["published_at"].is_null());
    let content = index["content"].as_str().unwrap();
    assert!(
        content.contains("[Earlier press release](/early)"),
        "{content}"
    );
    assert!(
        content.contains("[Latest annual earnings](/new)"),
        "{content}"
    );
    let cached = executor
        .execute(
            &policy,
            ToolMethod::WebFetch,
            json!({"source_id":source_id, "as_of":"2025-12-31"}),
        )
        .await;
    assert!(cached.unwrap_err().to_string().contains("as_of_later"));
    assert_eq!(script::requests().len(), 3);
}

#[tokio::test]
async fn web_as_of_rejects_a_definition_list_release_archive() {
    let html = r#"<!doctype html><html><head><title>Release archive</title></head>
      <body><main><h1>Release archive</h1><dl>
        <dt><time itemprop="datePublished" datetime="2024-01-01">2024-01-01</time></dt>
        <dd><a href="/early">Earlier press release</a></dd>
        <dt><time itemprop="datePublished" datetime="2026-05-07">2026-05-07</time></dt>
        <dd><a href="/new">Latest annual earnings</a></dd>
      </dl></main></body></html>"#;
    let url = "https://publisher.example/release-archive";
    let _script = script::install(vec![(
        url,
        vec![script::ok("text/html", html), script::ok("text/html", html)],
    )]);
    let temporary = tempfile::tempdir().unwrap();
    let executor = executor_for(&seeded_state(&temporary), Arc::new(ToolCapture::default()));
    let policy = policy(true, true);
    let result = executor
        .execute_for_delivery(
            &policy,
            ToolMethod::WebFetch,
            json!({"url":url, "as_of":"2025-12-31"}),
            "archive-as-of",
        )
        .await;
    assert!(result.unwrap_err().to_string().contains("as_of_later"));
    executor
        .commit_delivery(&policy, "archive-as-of")
        .await
        .unwrap();
    assert!(executor.capture.evidence_refs.lock().await.is_empty());

    let archive = executor
        .execute(&policy, ToolMethod::WebFetch, json!({"url":url}))
        .await
        .unwrap();
    assert!(archive["published_at"].is_null());
    assert!(archive["content"]
        .as_str()
        .unwrap()
        .contains("Latest annual earnings"));
}
