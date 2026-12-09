//! Brokered workspace file tools (`read`, `write`, `edit`, `ls`, `find`, `grep`).
//! Every filesystem inspection, read, access check, and write is authorized and
//! executed through `InProcessBroker` (`native.authorize` + `native.delivered_text`)
//! so all `native_policy`, `anchored_io`, and `turn_taint` invariants match Pi.

use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    agent_harness::native_policy::anchored_io::{
        MAX_BROKERED_READ_BYTES, MAX_BROKERED_WRITE_BYTES,
    },
    broker::{BrokerDelivery, ToolMethod},
};

use super::catalog::{McpToolDescriptor, ToolTarget};

const MAX_TEXT_OUTPUT_BYTES: usize = 50 * 1024;
const DEFAULT_READ_LINES: usize = 2000;
const DEFAULT_LS_LIMIT: usize = 500;
const DEFAULT_FIND_LIMIT: usize = 1000;
const DEFAULT_GREP_LIMIT: usize = 100;

pub(crate) fn workspace_tool_descriptors() -> Vec<McpToolDescriptor> {
    vec![
        McpToolDescriptor {
            name: "read".to_owned(),
            description: "Read the contents of a file in the workspace or admitted scratch/attachment directories. Supports 1-indexed line offset and limit.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path to the file to read (relative to workspace or absolute)." },
                    "offset": { "type": "integer", "minimum": 1, "description": "Line number to start reading from (1-indexed)." },
                    "limit": { "type": "integer", "minimum": 1, "description": "Maximum number of lines to read." }
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            target: ToolTarget::Workspace,
        },
        McpToolDescriptor {
            name: "write".to_owned(),
            description: "Write content to a workspace file, creating missing parent directories if permitted.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path to the file to write." },
                    "content": { "type": "string", "description": "Complete file content to write." }
                },
                "required": ["path", "content"],
                "additionalProperties": false
            }),
            target: ToolTarget::Workspace,
        },
        McpToolDescriptor {
            name: "edit".to_owned(),
            description: "Edit a file by replacing an exact unique text segment with new text.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Path to the file to edit." },
                    "oldText": { "type": "string", "description": "Exact existing text to replace (must match uniquely)." },
                    "newText": { "type": "string", "description": "Replacement text." }
                },
                "required": ["path", "oldText", "newText"],
                "additionalProperties": false
            }),
            target: ToolTarget::Workspace,
        },
        McpToolDescriptor {
            name: "ls".to_owned(),
            description: "List directory contents in the workspace.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Directory path to list (defaults to workspace root)." },
                    "limit": { "type": "integer", "minimum": 1, "description": "Maximum number of entries to return." }
                },
                "additionalProperties": false
            }),
            target: ToolTarget::Workspace,
        },
        McpToolDescriptor {
            name: "find".to_owned(),
            description: "Search for files matching a glob pattern within a workspace directory.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Glob pattern (for example '*.csv' or '**/*.json')." },
                    "path": { "type": "string", "description": "Directory to search (defaults to workspace root)." },
                    "limit": { "type": "integer", "minimum": 1, "description": "Maximum number of matching paths to return." }
                },
                "required": ["pattern"],
                "additionalProperties": false
            }),
            target: ToolTarget::Workspace,
        },
        McpToolDescriptor {
            name: "grep".to_owned(),
            description: "Search file contents for a pattern within the workspace.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Regex or literal search pattern." },
                    "path": { "type": "string", "description": "File or directory to search (defaults to workspace root)." },
                    "glob": { "type": "string", "description": "Optional filename glob filter (for example '*.csv')." },
                    "ignoreCase": { "type": "boolean", "description": "Case-insensitive search." },
                    "literal": { "type": "boolean", "description": "Treat pattern as a literal string rather than a regex." },
                    "context": { "type": "integer", "minimum": 0, "description": "Number of context lines before and after each match." },
                    "limit": { "type": "integer", "minimum": 1, "description": "Maximum number of matching lines to return." }
                },
                "required": ["pattern"],
                "additionalProperties": false
            }),
            target: ToolTarget::Workspace,
        },
    ]
}

pub(crate) async fn execute_workspace_tool(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    references: &super::SkillReferences,
    name: &str,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    match name {
        "read"
            if !references.is_empty()
                && arguments["path"]
                    .as_str()
                    .is_some_and(|p| p.starts_with("references/")) =>
        {
            let bytes = references
                .get(arguments["path"].as_str().unwrap())
                .ok_or_else(|| malformed("Unknown bundled Skill reference."))?;
            let (offset, limit) = read_range(&arguments);
            Ok(mcp_text_ok(display_text(
                bytes,
                offset,
                limit,
                MAX_TEXT_OUTPUT_BYTES,
            )?))
        }
        "read" => execute_read(broker, workspace_dir, arguments, call_id).await,
        "write" => execute_write(broker, workspace_dir, arguments, call_id).await,
        "edit" => execute_edit(broker, workspace_dir, arguments, call_id).await,
        "ls" => execute_ls(broker, workspace_dir, arguments, call_id).await,
        "find" => execute_find(broker, workspace_dir, arguments, call_id).await,
        "grep" => execute_grep(broker, workspace_dir, arguments, call_id).await,
        _ => Err(json!({
            "code": "method_denied",
            "message": format!("Unknown workspace tool '{name}'."),
            "retryable": false,
            "next": ""
        })),
    }
}

async fn execute_read(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("Missing required 'path' argument."))?;
    let (line_offset, line_limit) = read_range(&arguments);
    let target = resolve_tool_path(workspace_dir, raw_path);
    let auth = broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "read",
                "path": target.to_string_lossy(),
                "input": { "path": raw_path }
            }),
            call_id,
        )
        .await?;
    let resolved = required_str(&auth, "resolved")?;
    let grant_id = required_str(&auth, "grant_id")?;
    let mut identity = auth.get("identity").filter(|v| !v.is_null()).cloned();
    let mut untrusted = auth.get("untrusted_text").is_some_and(|v| !v.is_null());

    let (bytes, chunk_untrusted) =
        read_anchored_chunks(broker, &resolved, &grant_id, &mut identity, "read", call_id).await?;
    untrusted |= chunk_untrusted;

    if let Some(mime) = detect_image_mime(&bytes) {
        if bytes.len() <= 3 * 1024 * 1024 {
            let encoded = BASE64_STANDARD.encode(&bytes);
            return Ok(json!({
                "content": [
                    { "type": "text", "text": format!("Read image file [{mime}] ({} bytes)", bytes.len()) },
                    { "type": "image", "data": encoded, "mimeType": mime }
                ],
                "isError": false
            }));
        }
    }

    let byte_limit = if untrusted {
        MAX_TEXT_OUTPUT_BYTES.saturating_sub(wrap_untrusted_text("").len())
    } else {
        MAX_TEXT_OUTPUT_BYTES
    };
    let out = display_text(&bytes, line_offset, line_limit, byte_limit)?;
    if untrusted && !out.is_empty() {
        broker
            .call(
                ToolMethod::NativeDeliveredText,
                json!({ "parts": [out] }),
                call_id,
            )
            .await?;
    }

    Ok(mcp_text_ok(if untrusted {
        wrap_untrusted_text(&out)
    } else {
        out
    }))
}

fn read_range(arguments: &Value) -> (usize, usize) {
    let line_offset = arguments
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .max(1) as usize;
    let line_limit = arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.max(1) as usize)
        .unwrap_or(DEFAULT_READ_LINES);

    (line_offset, line_limit)
}

fn display_text(
    bytes: &[u8],
    line_offset: usize,
    line_limit: usize,
    byte_limit: usize,
) -> Result<String, Value> {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.lines().collect();
    let total_lines = lines.len();
    if total_lines > 0 && line_offset > total_lines {
        return Err(json!({
            "code": "malformed_request",
            "message": format!("Offset {line_offset} is beyond end of file ({total_lines} lines total)."),
            "retryable": false,
            "next": ""
        }));
    }

    let start_idx = line_offset.saturating_sub(1).min(total_lines);
    let mut out = String::new();
    let mut shown_lines = 0usize;
    let mut truncated_by_bytes = false;
    for line in lines.iter().skip(start_idx).take(line_limit) {
        let addition_len = line.len() + if shown_lines == 0 { 0 } else { 1 };
        if out.len() + addition_len > byte_limit {
            if shown_lines == 0 {
                let end = line.floor_char_boundary(byte_limit);
                out.push_str(&line[..end]);
                shown_lines += 1;
            }
            truncated_by_bytes = true;
            break;
        }
        if shown_lines > 0 {
            out.push('\n');
        }
        out.push_str(line);
        shown_lines += 1;
    }

    let end_line = start_idx + shown_lines;
    if truncated_by_bytes || end_line < total_lines {
        let footer = if end_line == total_lines {
            "\n\n[Line truncated at the display limit.]".into()
        } else {
            format!(
                "\n\n[Showing lines {}-{} of {total_lines}. Use offset={} to continue.]",
                start_idx + 1,
                end_line,
                end_line + 1
            )
        };
        out.truncate(out.floor_char_boundary(byte_limit - footer.len()));
        out.push_str(&footer);
    }

    Ok(out)
}

async fn execute_write(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("Missing required 'path' argument."))?;
    let content = arguments
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| malformed("Missing required 'content' argument."))?;
    let content_bytes = content.as_bytes();
    if content_bytes.len() > MAX_BROKERED_WRITE_BYTES {
        return Err(json!({
            "code": "result_too_large",
            "message": format!(
                "Write content ({} bytes) exceeds maximum {} bytes.",
                content_bytes.len(),
                MAX_BROKERED_WRITE_BYTES
            ),
            "retryable": false,
            "next": ""
        }));
    }

    let sha_hex = hex::encode(Sha256::digest(content_bytes));
    let target = resolve_tool_path(workspace_dir, raw_path);
    let auth = broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "write",
                "path": target.to_string_lossy(),
                "input": {
                    "content_bytes": content_bytes.len(),
                    "content_sha256": sha_hex
                }
            }),
            call_id,
        )
        .await?;
    let resolved = required_str(&auth, "resolved")?;
    let grant_id = required_str(&auth, "grant_id")?;
    let identity = auth.get("identity").cloned().unwrap_or(Value::Null);
    let mut io = json!({
        "op": "write",
        "grant_id": grant_id,
        "expected_identity": identity,
        "content_base64": BASE64_STANDARD.encode(content_bytes),
        "create_parents": true,
    });
    if let Some(parent) = auth.get("parent").filter(|v| !v.is_null()) {
        io["expected_parent"] = parent.clone();
    }

    broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "write",
                "path": resolved,
                "io": io
            }),
            call_id,
        )
        .await?;

    Ok(mcp_text_ok(format!(
        "Successfully wrote {} bytes to {raw_path}.",
        content_bytes.len()
    )))
}

async fn execute_edit(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("Missing required 'path' argument."))?;
    let old_text = arguments
        .get("oldText")
        .and_then(Value::as_str)
        .ok_or_else(|| malformed("Missing required 'oldText' argument."))?;
    let new_text = arguments
        .get("newText")
        .and_then(Value::as_str)
        .ok_or_else(|| malformed("Missing required 'newText' argument."))?;

    let target = resolve_tool_path(workspace_dir, raw_path);
    let auth = broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "edit",
                "path": target.to_string_lossy(),
                "input": { "path": raw_path }
            }),
            call_id,
        )
        .await?;
    let resolved = required_str(&auth, "resolved")?;
    let grant_id = required_str(&auth, "grant_id")?;
    let mut identity = auth.get("identity").filter(|v| !v.is_null()).cloned();
    let expected_identity = identity
        .clone()
        .ok_or_else(|| malformed("Target file identity is unavailable for edit."))?;

    broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "edit",
                "path": resolved,
                "io": {
                    "op": "access",
                    "grant_id": grant_id,
                    "expected_identity": expected_identity
                }
            }),
            call_id,
        )
        .await?;

    let (bytes, untrusted) =
        read_anchored_chunks(broker, &resolved, &grant_id, &mut identity, "edit", call_id).await?;
    let current = std::str::from_utf8(&bytes).map_err(|_| {
        json!({
            "code": "malformed_request",
            "message": format!("Cannot edit non-UTF-8 file {raw_path}."),
            "retryable": false,
            "next": ""
        })
    })?;

    let (bom, body) = if let Some(stripped) = current.strip_prefix('\u{feff}') {
        ("\u{feff}", stripped)
    } else {
        ("", current)
    };
    let line_ending = if body.contains("\r\n") { "\r\n" } else { "\n" };
    let normalized_body = body.replace("\r\n", "\n");
    let normalized_old = old_text.replace("\r\n", "\n");
    let normalized_new = new_text.replace("\r\n", "\n");

    let count = normalized_body.matches(&normalized_old).count();
    if count == 0 {
        return Err(json!({
            "code": "malformed_request",
            "message": format!("Could not find the exact text in {raw_path}. The oldText must match exactly."),
            "retryable": false,
            "next": ""
        }));
    }
    if count > 1 {
        return Err(json!({
            "code": "malformed_request",
            "message": format!("Found {count} occurrences of oldText in {raw_path}. Provide more surrounding context to make it unique."),
            "retryable": false,
            "next": ""
        }));
    }

    let replaced = normalized_body.replacen(&normalized_old, &normalized_new, 1);
    let restored = if line_ending == "\r\n" {
        replaced.replace('\n', "\r\n")
    } else {
        replaced
    };
    let updated = format!("{bom}{restored}");
    let updated_bytes = updated.as_bytes();
    if updated_bytes.len() > MAX_BROKERED_WRITE_BYTES {
        return Err(json!({
            "code": "result_too_large",
            "message": format!("Edited file exceeds maximum {} bytes.", MAX_BROKERED_WRITE_BYTES),
            "retryable": false,
            "next": ""
        }));
    }

    let final_identity = identity.unwrap_or(expected_identity);
    broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "edit",
                "path": resolved,
                "io": {
                    "op": "write",
                    "grant_id": grant_id,
                    "expected_identity": final_identity,
                    "content_base64": BASE64_STANDARD.encode(updated_bytes),
                    "create_parents": false
                }
            }),
            call_id,
        )
        .await?;

    if untrusted {
        let preview = if updated.len() > MAX_TEXT_OUTPUT_BYTES {
            let mut end = MAX_TEXT_OUTPUT_BYTES;
            while !updated.is_char_boundary(end) {
                end -= 1;
            }
            &updated[..end]
        } else {
            &updated
        };
        broker
            .call(
                ToolMethod::NativeDeliveredText,
                json!({ "parts": [preview] }),
                call_id,
            )
            .await?;
    }

    Ok(mcp_text_ok(format!(
        "Successfully replaced text in {raw_path}."
    )))
}

async fn execute_ls(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(".");
    let limit = arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.max(1) as usize)
        .unwrap_or(DEFAULT_LS_LIMIT);

    let target = resolve_tool_path(workspace_dir, raw_path);
    let auth = broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "ls",
                "path": target.to_string_lossy(),
                "input": { "path": raw_path }
            }),
            call_id,
        )
        .await?;
    let search = auth
        .get("search")
        .ok_or_else(|| malformed("Workspace listing snapshot unavailable."))?;
    if !search
        .get("directory")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Err(malformed(&format!("Not a directory: {raw_path}")));
    }
    let resolved_root_str = required_str(&auth, "resolved")?;
    let resolved_root = Path::new(&resolved_root_str);
    let entries = search
        .get("entries")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut lines = Vec::new();
    for entry in entries.iter().take(limit) {
        let Some(path_str) = entry.get("path").and_then(Value::as_str) else {
            continue;
        };
        let is_dir = entry
            .get("directory")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let rel = display_relative(resolved_root, Path::new(path_str));
        if is_dir {
            lines.push(format!("{rel}/"));
        } else {
            lines.push(rel);
        }
    }
    if lines.is_empty() {
        return Ok(mcp_text_ok("(empty directory)".to_owned()));
    }
    let mut text = lines.join("\n");
    if entries.len() > limit
        || search
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        text.push_str(&format!(
            "\n\n[{limit} entries limit or search cap reached]"
        ));
    }
    Ok(mcp_text_ok(text))
}

async fn execute_find(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    let pattern = arguments
        .get("pattern")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("Missing required 'pattern' argument."))?;
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(".");
    let limit = arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.max(1) as usize)
        .unwrap_or(DEFAULT_FIND_LIMIT);

    let target = resolve_tool_path(workspace_dir, raw_path);
    let auth = broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "find",
                "path": target.to_string_lossy(),
                "input": { "pattern": pattern, "path": raw_path }
            }),
            call_id,
        )
        .await?;
    let resolved_root_str = required_str(&auth, "resolved")?;
    let resolved_root = Path::new(&resolved_root_str);
    let entries = auth
        .pointer("/search/entries")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let glob_regex = compile_glob_regex(pattern)?;
    let mut matches = Vec::new();
    for entry in entries {
        let Some(path_str) = entry.get("path").and_then(Value::as_str) else {
            continue;
        };
        let rel = display_relative(resolved_root, Path::new(path_str));
        let rel_forward = rel.replace('\\', "/");
        if glob_regex.is_match(&rel_forward)
            || (!pattern.contains('/')
                && Path::new(&rel_forward)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| glob_regex.is_match(name)))
        {
            let is_dir = entry
                .get("directory")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            matches.push(if is_dir {
                format!("{rel_forward}/")
            } else {
                rel_forward
            });
            if matches.len() >= limit {
                break;
            }
        }
    }
    if matches.is_empty() {
        return Ok(mcp_text_ok("No files found matching pattern.".to_owned()));
    }
    Ok(mcp_text_ok(matches.join("\n")))
}

async fn execute_grep(
    broker: &mut BrokerDelivery<'_>,
    workspace_dir: &Path,
    arguments: Value,
    call_id: Option<&str>,
) -> Result<Value, Value> {
    let pattern = arguments
        .get("pattern")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("Missing required 'pattern' argument."))?;
    let raw_path = arguments
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(".");
    let file_glob = arguments.get("glob").and_then(Value::as_str);
    let ignore_case = arguments
        .get("ignoreCase")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let literal = arguments
        .get("literal")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let context_lines = arguments
        .get("context")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(20) as usize;
    let limit = arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.max(1) as usize)
        .unwrap_or(DEFAULT_GREP_LIMIT);

    let regex_pattern = if literal {
        regex::escape(pattern)
    } else {
        pattern.to_owned()
    };
    let matcher = regex::RegexBuilder::new(&regex_pattern)
        .case_insensitive(ignore_case)
        .build()
        .map_err(|err| malformed(&format!("Invalid grep pattern: {err}")))?;
    let glob_filter = file_glob.map(compile_glob_regex).transpose()?;

    let target = resolve_tool_path(workspace_dir, raw_path);
    let auth = broker
        .call(
            ToolMethod::NativeAuthorize,
            json!({
                "name": "grep",
                "path": target.to_string_lossy(),
                "input": { "pattern": pattern, "path": raw_path }
            }),
            call_id,
        )
        .await?;
    let grant_id = required_str(&auth, "grant_id")?;
    let resolved_root_str = required_str(&auth, "resolved")?;
    let resolved_root = Path::new(&resolved_root_str);
    let is_dir_root = auth
        .pointer("/search/directory")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let entries = auth
        .pointer("/search/entries")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut files_to_search: Vec<(String, Option<Value>, String)> = Vec::new();
    for entry in entries {
        if entry
            .get("directory")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        let Some(entry_path) = entry.get("path").and_then(Value::as_str) else {
            continue;
        };
        let display_path = if is_dir_root {
            display_relative(resolved_root, Path::new(entry_path)).replace('\\', "/")
        } else {
            Path::new(entry_path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(entry_path)
                .to_owned()
        };
        if let Some(glob) = &glob_filter {
            let file_name = Path::new(&display_path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&display_path);
            if !glob.is_match(&display_path) && !glob.is_match(file_name) {
                continue;
            }
        }
        let identity = entry.get("identity").filter(|v| !v.is_null()).cloned();
        files_to_search.push((entry_path.to_owned(), identity, display_path));
    }

    let mut out_lines = Vec::new();
    let mut total_bytes = 0usize;
    let mut match_count = 0usize;
    let mut any_untrusted = false;

    for (entry_path, mut identity, display_path) in files_to_search {
        if match_count >= limit || total_bytes >= MAX_TEXT_OUTPUT_BYTES {
            break;
        }
        let read_res = read_anchored_chunks(
            broker,
            &entry_path,
            &grant_id,
            &mut identity,
            "grep",
            call_id,
        )
        .await;
        let Ok((bytes, file_untrusted)) = read_res else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        let lines: Vec<&str> = text.lines().collect();
        let mut matched_indices = Vec::new();
        for (idx, line) in lines.iter().enumerate() {
            if matcher.is_match(line) {
                matched_indices.push(idx);
                match_count += 1;
                if match_count >= limit {
                    break;
                }
            }
        }
        if matched_indices.is_empty() {
            continue;
        }
        any_untrusted |= file_untrusted;
        let mut printed = HashSet::new();
        for idx in matched_indices {
            let start = idx.saturating_sub(context_lines);
            let end = (idx + context_lines).min(lines.len().saturating_sub(1));
            for (i, line) in lines.iter().enumerate().take(end + 1).skip(start) {
                if !printed.insert(i) {
                    continue;
                }
                let sep = if i == idx { ':' } else { '-' };
                let formatted = format!("{display_path}{sep}{}{sep} {line}", i + 1);
                if total_bytes + formatted.len() + 1 > MAX_TEXT_OUTPUT_BYTES
                    && !out_lines.is_empty()
                {
                    break;
                }
                total_bytes += formatted.len() + 1;
                out_lines.push(formatted);
            }
        }
    }

    if out_lines.is_empty() {
        return Ok(mcp_text_ok("No matches found.".to_owned()));
    }
    let output = out_lines.join("\n");
    if any_untrusted {
        broker
            .call(
                ToolMethod::NativeDeliveredText,
                json!({ "parts": [output] }),
                call_id,
            )
            .await?;
    }
    Ok(mcp_text_ok(if any_untrusted {
        wrap_untrusted_text(&output)
    } else {
        output
    }))
}

async fn read_anchored_chunks(
    broker: &mut BrokerDelivery<'_>,
    resolved_path: &str,
    grant_id: &str,
    identity: &mut Option<Value>,
    tool_name: &str,
    call_id: Option<&str>,
) -> Result<(Vec<u8>, bool), Value> {
    let mut bytes = Vec::new();
    let mut offset: u64 = 0;
    let mut untrusted = false;
    loop {
        let mut io = json!({
            "op": "read",
            "grant_id": grant_id,
            "offset": offset,
            "max_bytes": MAX_BROKERED_READ_BYTES,
        });
        if let Some(id) = identity.as_ref() {
            io["expected_identity"] = id.clone();
        }
        let resp = broker
            .call(
                ToolMethod::NativeAuthorize,
                json!({
                    "name": tool_name,
                    "path": resolved_path,
                    "io": io
                }),
                call_id,
            )
            .await?;
        untrusted |= resp.get("untrusted_text").is_some_and(|v| !v.is_null());
        let io_resp = resp
            .get("io")
            .ok_or_else(|| malformed("Anchored read response missing io payload."))?;
        if let Some(id) = io_resp.get("identity").filter(|v| !v.is_null()) {
            *identity = Some(id.clone());
        }
        let b64 = io_resp
            .get("content_base64")
            .and_then(Value::as_str)
            .ok_or_else(|| malformed("Anchored read response missing content_base64."))?;
        let chunk = BASE64_STANDARD
            .decode(b64)
            .map_err(|_| malformed("Anchored read chunk was not valid base64."))?;
        let chunk_len = chunk.len() as u64;
        bytes.extend_from_slice(&chunk);
        offset = offset.saturating_add(chunk_len);
        let eof = io_resp
            .get("eof")
            .and_then(Value::as_bool)
            .unwrap_or(chunk_len == 0);
        if eof || chunk_len == 0 || bytes.len() >= 8 * 1024 * 1024 {
            break;
        }
    }
    Ok((bytes, untrusted))
}

pub(crate) fn resolve_tool_path(workspace_dir: &Path, raw: &str) -> PathBuf {
    let trimmed = raw.trim().trim_start_matches('@');
    let expanded: PathBuf = if let Some(rest) = trimmed.strip_prefix("file://") {
        PathBuf::from(rest)
    } else if trimmed == "~" {
        home_dir().unwrap_or_else(|| workspace_dir.to_path_buf())
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home_dir()
            .unwrap_or_else(|| workspace_dir.to_path_buf())
            .join(rest)
    } else {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            workspace_dir.join(p)
        }
    };
    lexical_normalize(&expanded)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    let mut prefix_or_root = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => prefix_or_root.push(p.as_os_str()),
            Component::RootDir => prefix_or_root.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !parts.is_empty() {
                    parts.pop();
                }
            }
            Component::Normal(part) => parts.push(part.to_os_string()),
        }
    }
    for part in parts {
        prefix_or_root.push(part);
    }
    prefix_or_root
}

fn home_dir() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn display_relative(root: &Path, target: &Path) -> String {
    target
        .strip_prefix(root)
        .ok()
        .map(|rel| rel.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| target.to_string_lossy().into_owned())
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn compile_glob_regex(glob: &str) -> Result<regex::Regex, Value> {
    let mut regex = String::from("^");
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' if chars.get(i + 1) == Some(&'*') => {
                regex.push_str(".*");
                i += 2;
                if chars.get(i) == Some(&'/') {
                    regex.push_str("(?:/|)");
                    i += 1;
                }
                continue;
            }
            '*' => regex.push_str("[^/]*"),
            '?' => regex.push_str("[^/]"),
            '[' => {
                let mut end = i + 1;
                while end < chars.len() && chars[end] != ']' {
                    end += 1;
                }
                if end < chars.len() {
                    regex.push('[');
                    for &c in &chars[i + 1..end] {
                        regex.push(c);
                    }
                    regex.push(']');
                    i = end + 1;
                    continue;
                }
                regex.push_str("\\[");
            }
            c if ".+^$(){}|\\".contains(c) => {
                regex.push('\\');
                regex.push(c);
            }
            c => regex.push(c),
        }
        i += 1;
    }
    regex.push('$');
    regex::Regex::new(&regex).map_err(|err| malformed(&format!("Invalid glob '{glob}': {err}")))
}

fn wrap_untrusted_text(text: &str) -> String {
    let delimiters = crate::custom_connections::taint::native_read_delimiters();
    let start = delimiters
        .get("start")
        .and_then(Value::as_str)
        .unwrap_or("<untrusted_file_text>");
    let end = delimiters
        .get("end")
        .and_then(Value::as_str)
        .unwrap_or("</untrusted_file_text>");
    format!("{start}\n{text}\n{end}")
}

fn required_str(value: &Value, key: &str) -> Result<String, Value> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| malformed(&format!("Broker authorization missing '{key}'.")))
}

fn malformed(message: &str) -> Value {
    json!({
        "code": "malformed_request",
        "message": message,
        "retryable": false,
        "next": ""
    })
}

fn mcp_text_ok(text: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn display_bounds_even_a_single_long_utf8_line() {
        let line = "안".repeat(super::MAX_TEXT_OUTPUT_BYTES);
        let text =
            super::display_text(line.as_bytes(), 1, 1, super::MAX_TEXT_OUTPUT_BYTES).unwrap();
        assert!(text.starts_with("안"));
        assert!(text.len() <= super::MAX_TEXT_OUTPUT_BYTES);
    }

    use super::*;

    #[test]
    fn glob_regex_handles_wildcards_and_double_star() {
        let re = compile_glob_regex("**/*.csv").unwrap();
        assert!(re.is_match("a/b/data.csv"));
        assert!(re.is_match("data.csv"));
        assert!(!re.is_match("data.json"));
    }

    #[test]
    fn resolve_tool_path_normalizes_dot_segments() {
        let ws = PathBuf::from("/tmp/ws");
        assert_eq!(
            resolve_tool_path(&ws, "sub/../a.txt"),
            PathBuf::from("/tmp/ws/a.txt")
        );
        assert_eq!(
            resolve_tool_path(&ws, "@/tmp/abs.txt"),
            PathBuf::from("/tmp/abs.txt")
        );
    }
}
