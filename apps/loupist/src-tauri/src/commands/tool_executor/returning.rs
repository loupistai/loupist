//! Third-party text that comes back from retained material in a later turn
//! (B87). A saved Source a publisher or a search wrote, a custom connection's
//! saved result, and a dataset retained from a text route return delimited and
//! raise the untrusted-text tier, as they did when they first arrived. The
//! user's own files and statements, a shared pack's Sources (delimited by
//! `sharing/delivery.rs`) and reviewed numeric data return as they are.
use super::*;
use crate::custom_connections::taint::{retained_trusted, Returning, ReturningSource};

/// A Source pointer with a real record id. `""` is not a missing field: it is
/// an empty id, and a Source lookup of it fails the whole delivery.
/// A span that could not be resolved is still someone else's text. The label
/// names no title or URL, because those are what could not be resolved.
fn unresolved_label(row: &Value) -> Option<String> {
    row.get("evidenceUnresolved")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        .then(|| "saved Source".to_owned())
}

fn read_target(value: &Value) -> Option<(&str, Option<&str>, &str)> {
    let record = value
        .get("recordId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?;
    let revision = value
        .get("revisionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let span = value.get("spanId").and_then(Value::as_str).unwrap_or("");
    Some((record, revision, span))
}

impl AppToolExecutor {
    /// The third-party text this result brings back, if any. Called before the
    /// result is delivered, so the tier rises first.
    pub(super) fn returning_untrusted(
        &self,
        method: ToolMethod,
        result: &Value,
    ) -> Result<Option<Returning>, BrokerError> {
        match method {
            ToolMethod::ScheduleRead
            | ToolMethod::ScheduleCreate
            | ToolMethod::TriggerSave
            | ToolMethod::ScheduleHandoff
            | ToolMethod::ScheduleUpdate
            | ToolMethod::ScheduleSetStatus
            | ToolMethod::ScheduleDelete
            | ToolMethod::ScheduleRunNow
            | ToolMethod::ScheduleStop => {
                let mut fields = BTreeMap::new();
                let mut check = |pointer: String| {
                    if result
                        .pointer(&pointer)
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.is_empty())
                    {
                        fields.insert(pointer, "trigger check result".into());
                    }
                };
                for prefix in ["/trigger/last", "/dry_run"] {
                    for field in [
                        "reading",
                        "today_reading",
                        "error",
                        "error_code/tool",
                        "as_of",
                    ] {
                        if method == ToolMethod::TriggerSave
                            && prefix == "/dry_run"
                            && matches!(field, "error" | "error_code/tool")
                            && result.pointer("/dry_run/host_diagnostic")
                                == Some(&Value::Bool(true))
                        {
                            continue;
                        }
                        check(format!("{prefix}/{field}"));
                    }
                }
                for (path, fields) in [
                    (
                        "/trigger/evaluations",
                        &["reading", "error", "error_code/tool", "as_of"][..],
                    ),
                    ("/dry_run/days", &["reading"][..]),
                ] {
                    if let Some(rows) = result.pointer(path).and_then(Value::as_array) {
                        for index in 0..rows.len() {
                            for field in fields {
                                check(format!("{path}/{index}/{field}"));
                            }
                        }
                    }
                }
                Ok((!fields.is_empty()).then_some(Returning::Fields(fields)))
            }
            ToolMethod::ScriptRead | ToolMethod::ScriptList | ToolMethod::ScriptSave => {
                let mut fields = BTreeMap::new();
                let outside = |value: &Value| {
                    value.pointer("/metadata/afterOutsideText") == Some(&Value::Bool(true))
                };
                let mut script = |prefix: &str| {
                    for field in ["title", "summary", "args"] {
                        fields.insert(
                            format!("{prefix}/metadata/{field}"),
                            "saved script content".into(),
                        );
                    }
                };
                match method {
                    ToolMethod::ScriptRead if outside(&result["summary"]) => {
                        script("/summary");
                        fields.insert("/code".into(), "saved Python code".into());
                    }
                    ToolMethod::ScriptSave if outside(result) => script(""),
                    ToolMethod::ScriptList => {
                        for (index, item) in result.as_array().into_iter().flatten().enumerate() {
                            if outside(item) {
                                script(&format!("/{index}"));
                            }
                        }
                    }
                    _ => {}
                }
                Ok((!fields.is_empty()).then_some(Returning::Fields(fields)))
            }
            ToolMethod::RunResultsList => {
                // The registry stores warnings before presentation delimiters.
                // Listing receipts must not promote provider prose to host advice.
                let fields = result
                    .get("results")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .filter(|(_, entry)| {
                        entry
                            .get("warnings")
                            .and_then(Value::as_array)
                            .is_some_and(|warnings| !warnings.is_empty())
                            && self.receipt_carries_untrusted_text(entry)
                    })
                    .map(|(index, _)| {
                        (
                            format!("/results/{index}/warnings"),
                            "tool result warnings".into(),
                        )
                    })
                    .collect::<BTreeMap<_, _>>();
                Ok((!fields.is_empty()).then_some(Returning::Fields(fields)))
            }
            ToolMethod::PythonRun if result["untrusted_input"] == true => {
                Ok(Some(Returning::Fields(BTreeMap::from([
                    (
                        "/stdout".into(),
                        "Python result from third-party data".into(),
                    ),
                    (
                        "/stderr".into(),
                        "Python result from third-party data".into(),
                    ),
                ]))))
            }
            ToolMethod::ChatHistory if result.get("finished_at_ms").is_some() => {
                let mut fields = BTreeMap::from([
                    ("/content".into(), "saved hand-off answer".into()),
                    ("/title".into(), "saved hand-off title".into()),
                ]);
                if let Some(guidance) = result.get("user_guidance").and_then(Value::as_array) {
                    fields.extend((0..guidance.len()).map(|index| {
                        (
                            format!("/user_guidance/{index}/content"),
                            "saved hand-off user guidance".into(),
                        )
                    }));
                }
                Ok(Some(Returning::Fields(fields)))
            }
            ToolMethod::ConversationMemory | ToolMethod::ChatHistory => {
                self.returning_messages(method, result)
            }
            ToolMethod::WorldRead if result["scope"] == "world" => {
                let view = result
                    .get("text")
                    .and_then(Value::as_str)
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .ok_or(BrokerError::Malformed)?;
                Ok(self
                    .third_party_world(result, Some(&view))?
                    .map(Returning::Source))
            }
            ToolMethod::DatasetDescribe
            | ToolMethod::DatasetQuery
            | ToolMethod::DatasetImport
            | ToolMethod::DatasetExport => {
                let reference = result
                    .get(
                        if matches!(
                            method,
                            ToolMethod::DatasetImport | ToolMethod::DatasetExport
                        ) {
                            "dataset_ref"
                        } else {
                            "ref"
                        },
                    )
                    .ok_or(BrokerError::Malformed)?;
                let (Some(dataset_id), Some(revision)) = (
                    reference.get("dataset_id").and_then(Value::as_str),
                    reference
                        .get("revision")
                        .and_then(Value::as_u64)
                        .and_then(|revision| u32::try_from(revision).ok()),
                ) else {
                    return Err(BrokerError::Malformed);
                };
                let metadata = self
                    .state
                    .store
                    .dataset_metadata(&self.loupist_id, dataset_id, revision)
                    .map_err(command_error)?;
                Ok((!retained_trusted(&metadata)).then(|| {
                    let label = dataset_label(dataset_id, &metadata);
                    if matches!(
                        method,
                        ToolMethod::DatasetImport | ToolMethod::DatasetExport
                    ) {
                        let field = if method == ToolMethod::DatasetImport {
                            "/data_summary"
                        } else {
                            "/columns"
                        };
                        Returning::Fields(BTreeMap::from([(field.into(), label)]))
                    } else {
                        Returning::Whole(label)
                    }
                }))
            }
            ToolMethod::WorkspaceCapture if result["trust"] == "third_party_text" => {
                Ok(Some(Returning::Fields(BTreeMap::from([(
                    "/content".into(),
                    "app-exported text".into(),
                )]))))
            }
            ToolMethod::WorldRead
                if result.get("scope").and_then(Value::as_str) == Some("source") =>
            {
                let span = result.pointer("/source/spanId").and_then(Value::as_str);
                let (Some(record_id), Some(span_id)) =
                    (result.get("recordId").and_then(Value::as_str), span)
                else {
                    return Ok(None);
                };
                let revision_id = result.get("revisionId").and_then(Value::as_str);
                Ok(self
                    .third_party_source(record_id, revision_id, span_id)?
                    .map(Returning::Source))
            }
            ToolMethod::WorldSearch => {
                let mut sources = BTreeMap::new();
                let hits = result.get("hits").and_then(Value::as_array);
                let mut checked = BTreeSet::new();
                for hit in hits.into_iter().flatten() {
                    if !matches!(
                        hit.get("scope").and_then(Value::as_str),
                        Some("source" | "world")
                    ) {
                        continue;
                    }
                    let text = |key: &str| hit.get(key).and_then(Value::as_str);
                    let Some(record_id) = text("recordId") else {
                        continue;
                    };
                    // A hit on the Source's title carries no span: judge the
                    // whole Source. Hits are wrapped per Source.
                    let span_id = text("spanId").unwrap_or_default();
                    if !checked.insert((record_id, text("objectId").unwrap_or(span_id)))
                        || sources.contains_key(record_id)
                    {
                        continue;
                    }
                    let label = if hit["scope"] == "world" {
                        self.third_party_world(hit, hit.get("view"))?
                    } else {
                        self.third_party_source(record_id, text("revisionId"), span_id)?
                    };
                    if let Some(label) = label {
                        sources.insert(record_id.to_owned(), label);
                    }
                }
                Ok((!sources.is_empty()).then_some(Returning::Hits(sources)))
            }
            ToolMethod::WorldChanges | ToolMethod::AssetPageRead => {
                self.returning_change_feed(method, result)
            }
            _ => Ok(None),
        }
    }

    /// Publisher text in a change feed, including a comparison and the feed
    /// embedded in an asset page. A clean feed does not raise the turn.
    fn returning_change_feed(
        &self,
        method: ToolMethod,
        result: &Value,
    ) -> Result<Option<Returning>, BrokerError> {
        let mut fields = BTreeMap::new();
        let roots: Vec<(&str, &Value)> = if method == ToolMethod::AssetPageRead {
            result
                .get("sinceRead")
                .map(|feed| ("/sinceRead", feed))
                .into_iter()
                .collect()
        } else {
            vec![("", result)]
        };
        for (prefix, root) in roots {
            if let Some(rows) = root.get("changes").and_then(Value::as_array) {
                for (index, row) in rows.iter().enumerate() {
                    // A disputed or withdrawn row has no event Source. An empty
                    // record id is not a Source, and looking it up fails the feed.
                    // The displayed proposition also carries the claim's evidence,
                    // which can be a publisher's even when the event Source is the user's.
                    let event = row.pointer("/source/readArgs").and_then(read_target);
                    let mut event_label = None;
                    if let Some((record, revision, span)) = event {
                        if let Some(source) = self.third_party_source(record, revision, span)? {
                            event_label = Some(source.label);
                        }
                    }
                    let mut evidence_label = None;
                    if let Some(evidence) = row.get("evidence").and_then(Value::as_array) {
                        for item in evidence {
                            let Some((record, revision, span)) = read_target(item) else {
                                continue;
                            };
                            if event.is_some_and(|(event_record, _, event_span)| {
                                event_record == record && event_span == span
                            }) {
                                continue;
                            }
                            if let Some(source) = self.third_party_source(record, revision, span)? {
                                evidence_label = Some(source.label);
                                break;
                            }
                        }
                    }
                    if let Some(label) = event_label
                        .clone()
                        .or(evidence_label)
                        .or_else(|| unresolved_label(row))
                    {
                        let pointer = format!("{prefix}/changes/{index}/proposition");
                        if result.pointer(&pointer).and_then(Value::as_str).is_some() {
                            fields.insert(pointer, label);
                        }
                    }
                    // The event Source's title keeps that Source's own attribution.
                    // A publisher claim does not relabel the user's supporting note.
                    if let Some(label) = event_label {
                        let pointer = format!("{prefix}/changes/{index}/source/title");
                        if result.pointer(&pointer).and_then(Value::as_str).is_some() {
                            fields.insert(pointer, label);
                        }
                    }
                }
            }
            for side in ["from", "to"] {
                // A blank title is a Source the cutoff has not reached. Its
                // record is not looked up, so its title and URL cannot label
                // a proposition that is still visible.
                let title = root
                    .pointer(&format!("/{side}/title"))
                    .and_then(Value::as_str)
                    .filter(|title| !title.is_empty());
                let Some(_) = title else {
                    continue;
                };
                let Some(record) = root
                    .pointer(&format!("/{side}/recordId"))
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                else {
                    continue;
                };
                let Some(source) = self.third_party_source(record, None, "")? else {
                    continue;
                };
                fields.insert(format!("{prefix}/{side}/title"), source.label);
            }
            for list in [
                "ended_by_to",
                "new_in_to",
                "restated",
                "not_restated",
                "endedByTo",
                "newInTo",
                "notRestated",
            ] {
                let Some(rows) = root.get(list).and_then(Value::as_array) else {
                    continue;
                };
                for (index, row) in rows.iter().enumerate() {
                    if row.get("proposition").and_then(Value::as_str).is_none() {
                        continue;
                    }
                    let mut label = None;
                    if let Some(evidence) = row.get("evidence").and_then(Value::as_array) {
                        for item in evidence {
                            let Some((record, revision, span)) = read_target(item) else {
                                continue;
                            };
                            if let Some(source) = self.third_party_source(record, revision, span)? {
                                label = Some(source.label);
                                break;
                            }
                        }
                    }
                    let label = label.or_else(|| unresolved_label(row));
                    if let Some(label) = label {
                        fields.insert(format!("{prefix}/{list}/{index}/proposition"), label);
                    }
                }
            }
        }
        Ok((!fields.is_empty()).then_some(Returning::Fields(fields)))
    }

    fn receipt_carries_untrusted_text(&self, entry: &Value) -> bool {
        let runtime = entry["runtime_id"].as_str().unwrap_or_default();
        let name = entry["tool_name"].as_str().unwrap_or_default();
        let method = ToolMethod::from_tool_name(name)
            .filter(|method| {
                method
                    .producer()
                    .is_some_and(|producer| producer.runtime == runtime)
            })
            .unwrap_or(ToolMethod::McpCall);
        crate::custom_connections::taint::carries_untrusted_text(
            method,
            &json!({"server_id": runtime, "tool_name": name}),
            &self.state.artifacts.mcp_runtimes,
        )
    }

    pub(super) async fn returning_artifact_titles(
        &self,
        policy: &ToolPolicy,
        result: &Value,
    ) -> Result<Option<Returning>, BrokerError> {
        let mut fields = BTreeMap::new();
        // Every item normally belongs to one Chat; load that transcript once.
        let mut messages: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (index, entry) in result["artifacts"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let Some(id) = entry["artifact_id"].as_str() else {
                continue;
            };
            let resolved = self.current_artifact(policy, id, None).await?;
            let artifact = resolved.artifact;
            if resolved.is_draft && self.capture.turn_taint.has_untrusted_content() {
                fields.insert(
                    format!("/artifacts/{index}/title"),
                    "saved artifact from third-party text".into(),
                );
                continue;
            }
            if let std::collections::btree_map::Entry::Vacant(slot) =
                messages.entry(artifact.chat_session_id.clone())
            {
                let chat = self
                    .state
                    .store
                    .get_chat(&artifact.chat_session_id)
                    .map_err(store_error)?;
                let untrusted = chat
                    .filter(|chat| chat.loupist_id == self.loupist_id)
                    .into_iter()
                    .flat_map(|chat| chat.messages)
                    .filter(crate::domain::ChatMessage::has_untrusted_text)
                    .map(|message| message.id)
                    .collect();
                slot.insert(untrusted);
            }
            let revision = resolved.revision;
            if messages[&artifact.chat_session_id].contains(&revision.source_message_id) {
                fields.insert(
                    format!("/artifacts/{index}/title"),
                    "saved artifact from third-party text".into(),
                );
            }
        }
        Ok((!fields.is_empty()).then_some(Returning::Fields(fields)))
    }

    pub(super) async fn returning_artifact(
        &self,
        policy: &ToolPolicy,
        method: ToolMethod,
        result: &Value,
    ) -> Result<Option<Returning>, BrokerError> {
        let artifact_id = result
            .get("artifact_id")
            .or_else(|| result.pointer("/artifact/artifact_id"))
            .or_else(|| result.pointer("/artifact/id"))
            .and_then(Value::as_str)
            .ok_or(BrokerError::Malformed)?;
        let revision_id = result
            .get("revision")
            .and_then(Value::as_u64)
            .or_else(|| result.pointer("/artifact/revision").and_then(Value::as_u64))
            .or_else(|| result.pointer("/revision/revision").and_then(Value::as_u64))
            .and_then(|revision| u32::try_from(revision).ok());
        let resolved = self
            .current_artifact(policy, artifact_id, revision_id)
            .await?;
        let dataset_id = if method == ToolMethod::ChartQuery {
            result.get("dataset_id")
        } else {
            result.pointer("/chart/dataset_id")
        }
        .and_then(Value::as_str);
        let mut untrusted = false;
        if let Some(id) = dataset_id {
            let dataset = resolved
                .chart_dataset
                .as_ref()
                .filter(|dataset| dataset.id == id)
                .ok_or(BrokerError::Malformed)?;
            if let crate::chat::chart::ChartDatasetLineage::FromDataset {
                dataset_id,
                revision,
                ..
            } = &dataset.lineage
            {
                // The chart keeps its rows after its input revision is replaced.
                // An unavailable original class must never become trusted.
                untrusted = !self
                    .state
                    .store
                    .dataset_metadata(&self.loupist_id, dataset_id, *revision)
                    .is_ok_and(|metadata| retained_trusted(&metadata));
            }
        }
        untrusted |= if resolved.is_draft {
            self.capture.turn_taint.has_untrusted_content()
        } else {
            self.message_untrusted(
                &resolved.artifact.chat_session_id,
                &resolved.revision.source_message_id,
            )?
        };
        if !untrusted {
            return Ok(None);
        }
        let pointers: &[&str] = if method == ToolMethod::ChartQuery {
            &["/columns", "/rows"]
        } else {
            &[
                "/artifact/title",
                "/chart",
                "/dataset",
                "/grid",
                "/revision/payload",
            ]
        };
        Ok(Some(Returning::Fields(
            pointers
                .iter()
                .filter(|p| result.pointer(p).is_some())
                .map(|p| {
                    (
                        (*p).to_owned(),
                        "saved artifact from third-party text".into(),
                    )
                })
                .collect(),
        )))
    }

    fn message_untrusted(&self, chat_id: &str, message_id: &str) -> Result<bool, BrokerError> {
        let chat = self.state.store.get_chat(chat_id).map_err(store_error)?;
        Ok(chat
            .filter(|chat| chat.loupist_id == self.loupist_id)
            .is_some_and(|chat| {
                chat.messages
                    .iter()
                    .find(|message| message.id == message_id)
                    .is_some_and(crate::domain::ChatMessage::has_untrusted_text)
            }))
    }

    fn returning_messages(
        &self,
        method: ToolMethod,
        result: &Value,
    ) -> Result<Option<Returning>, BrokerError> {
        let mut fields = BTreeMap::new();
        let mut inspect = |entry: &Value, prefix: &str| -> Result<(), BrokerError> {
            let (chat, message, keys) = if method == ToolMethod::ChatHistory {
                (
                    self.capture.bound_chat_id.as_deref(),
                    entry.get("message_id").and_then(Value::as_str),
                    &["content"][..],
                )
            } else {
                (
                    entry.get("chatId").and_then(Value::as_str),
                    entry.get("messageId").and_then(Value::as_str),
                    &["text", "snippet", "title"][..],
                )
            };
            if let (Some(chat), Some(message)) = (chat, message) {
                if self.message_untrusted(chat, message)? {
                    for key in keys {
                        if entry.get(*key).is_some() {
                            fields.insert(
                                format!("{prefix}/{key}"),
                                format!("earlier reply {message}"),
                            );
                        }
                    }
                }
            }
            Ok(())
        };
        inspect(result, "")?;
        for (index, entry) in result
            .get("messages")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            inspect(entry, &format!("/messages/{index}"))?;
        }
        Ok((!fields.is_empty()).then_some(Returning::Fields(fields)))
    }

    fn third_party_world(
        &self,
        result: &Value,
        view: Option<&Value>,
    ) -> Result<Option<ReturningSource>, BrokerError> {
        // A delivered view is already as of its date; a bare hit takes the
        // turn's cutoff, so no later Source becomes its label.
        let cutoff =
            crate::commands::knowledge::as_of::Cutoff::parse(self.capture.turn_as_of.as_deref());
        let (targets, unresolved) = crate::commands::knowledge::returning_world_sources(
            &self.state,
            &self.loupist_id,
            result,
            view,
            cutoff,
        )
        .map_err(command_error)?;
        if unresolved {
            return Ok(Some(ReturningSource {
                label: "World claim with unavailable Source".into(),
                page_url: None,
            }));
        }
        for target in targets {
            if let Some(mut source) = self.third_party_source(
                &target.record_id,
                Some(&target.revision_id),
                &target.span_id,
            )? {
                // A claim can span many Sources and has no page URL of its own.
                source.page_url = None;
                return Ok(Some(source));
            }
        }
        Ok(None)
    }

    /// The source label of a Source span (every span, for an empty `span_id`)
    /// someone else wrote: a publisher, a search provider or a custom
    /// connection. A saved provider payload whose dataset is recorded as
    /// numeric is data, not text; a lookup that cannot tell fails closed. The
    /// Source's own site does not become a site this turn has seen: its author
    /// may own it, and the user did not ask to open it now.
    fn third_party_source(
        &self,
        record_id: &str,
        revision_id: Option<&str>,
        span_id: &str,
    ) -> Result<Option<ReturningSource>, BrokerError> {
        let spans = crate::commands::knowledge::source_span_authorship(
            &self.state,
            &self.loupist_id,
            record_id,
            revision_id,
            span_id,
        )
        .map_err(command_error)?;
        if spans.is_empty() {
            return Ok(Some(ReturningSource {
                label: format!("saved Source {record_id}"),
                page_url: None,
            }));
        }
        let Some(span) = spans
            .into_iter()
            .find(|span| span.untrusted(&self.state, &self.loupist_id))
        else {
            return Ok(None);
        };
        let locator = span
            .origin_locator
            .filter(|locator| locator.starts_with("http://") || locator.starts_with("https://"));
        let label = match &locator {
            Some(locator) => format!("saved Source: {locator}"),
            None => format!("saved Source: {}", span.title),
        };
        Ok(Some(ReturningSource {
            label,
            page_url: locator,
        }))
    }
}

/// Lens bodies, Journal entries and notes are the user's own words: a URL that
/// carries them is refused after third-party text (B88). Principles and the
/// standing perspective are protected when the turn's context is built.
pub(super) fn protect_private_text(
    taint: &crate::custom_connections::taint::TurnTaint,
    method: ToolMethod,
    result: &Value,
) {
    fn strings<'a>(value: &'a Value, out: &mut Vec<&'a str>) {
        match value {
            Value::String(text) => out.push(text),
            Value::Array(items) => items.iter().for_each(|item| strings(item, out)),
            Value::Object(map) => map.values().for_each(|item| strings(item, out)),
            _ => {}
        }
    }
    let mut texts = Vec::new();
    match method {
        ToolMethod::LensRead => strings(&result["text"], &mut texts),
        ToolMethod::ConversationMemory => {
            if result.get("scope").and_then(Value::as_str) == Some("research") {
                strings(&result["text"], &mut texts);
            }
            strings(&result["note"], &mut texts);
        }
        _ => {}
    }
    for text in texts {
        taint.protect_private_text(text);
    }
}

/// `dataset {id} ({tool})`, naming the route that produced it when recorded.
fn dataset_label(dataset_id: &str, metadata: &Value) -> String {
    let producer = metadata
        .pointer("/request/tool_name")
        .or_else(|| metadata.get("producer"))
        .or_else(|| metadata.get("origin"))
        .and_then(Value::as_str)
        .unwrap_or("unknown origin");
    format!("dataset {dataset_id} ({producer})")
}
