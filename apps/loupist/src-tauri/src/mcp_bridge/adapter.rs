//! MCP JSON-RPC 2.0 dispatcher backed by `InProcessBroker` and Loupist's active tool catalog.

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex, RwLock},
};

use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::broker::{BrokerDelivery, InProcessBroker, ToolMethod};

use super::{
    catalog::{
        activate_component_tools, descriptor_from_external, initial_descriptors,
        unloaded_component_for_tool, McpToolDescriptor, ToolTarget,
    },
    workspace_mcp, McpConnectionTool, McpToolEvent,
};

const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";

pub(crate) type HostNoteQueue = Arc<Mutex<VecDeque<String>>>;

pub(crate) fn push_host_note(queue: &HostNoteQueue, note: String) {
    queue
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .push_back(note);
}

pub(crate) struct McpAdapter {
    events: tokio::sync::mpsc::Sender<McpToolEvent>,
    broker: Arc<InProcessBroker>,
    skill_references: super::SkillReferences,
    workspace_dir: PathBuf,
    enabled_capabilities: BTreeSet<String>,
    state: RwLock<AdapterState>,
    notifications: broadcast::Sender<String>,
    host_notes: HostNoteQueue,
}

struct AdapterState {
    tools: BTreeMap<String, McpToolDescriptor>,
    loaded_components: BTreeSet<String>,
}

pub(crate) enum DispatchOutcome {
    Response(Value),
    Accepted,
}

pub(crate) struct McpDelivery<'a> {
    receipt: BrokerDelivery<'a>,
    call_id: Option<String>,
    output: Value,
    notes: Vec<String>,
}

impl McpDelivery<'_> {
    pub(crate) async fn settle(self, adapter: &McpAdapter, delivered: bool) -> std::io::Result<()> {
        let Self {
            mut receipt,
            call_id,
            output,
            notes,
        } = self;
        let result = if delivered {
            receipt.commit().await.map_err(std::io::Error::other)
        } else {
            receipt.discard().await;
            Ok(())
        };
        if !delivered || result.is_err() {
            let mut queue = adapter.host_notes.lock().unwrap_or_else(|e| e.into_inner());
            for note in notes.into_iter().rev() {
                queue.push_front(note);
            }
        }
        if let Some(call_id) = call_id {
            let output = if delivered && result.is_ok() {
                output
            } else {
                format_broker_error(json!({"message": "Tool delivery was discarded."}))
            };
            let _ = adapter
                .events
                .send(McpToolEvent::Finished {
                    call_id,
                    failed: output["isError"] == true,
                    output,
                })
                .await;
        }
        result
    }
}

impl McpAdapter {
    pub(crate) fn new(
        events: tokio::sync::mpsc::Sender<McpToolEvent>,
        broker: Arc<InProcessBroker>,
        workspace_dir: PathBuf,
        enabled_capabilities: BTreeSet<String>,
        preloaded_capabilities: BTreeSet<String>,
        initial_mcp_tools: Vec<McpConnectionTool>,
        skill_references: super::SkillReferences,
    ) -> Arc<Self> {
        let (tools, loaded_components) = initial_descriptors(
            broker.policy(),
            &enabled_capabilities,
            &preloaded_capabilities,
            &initial_mcp_tools,
        );
        let (notifications, _) = broadcast::channel(32);
        Arc::new(Self {
            events,
            broker,
            workspace_dir,
            skill_references,
            enabled_capabilities,
            state: RwLock::new(AdapterState {
                tools,
                loaded_components,
            }),
            notifications,
            host_notes: Arc::default(),
        })
    }

    pub(crate) fn host_notes(&self) -> HostNoteQueue {
        Arc::clone(&self.host_notes)
    }

    fn append_host_notes(&self, result: &mut Value) -> Vec<String> {
        let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) else {
            return Vec::new();
        };
        let pending: Vec<String> = {
            let mut queue = self
                .host_notes
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            queue.drain(..).collect()
        };

        for note in &pending {
            content.push(json!({ "type": "text", "text": note }));
        }
        pending
    }

    pub(crate) fn subscribe_notifications(&self) -> broadcast::Receiver<String> {
        self.notifications.subscribe()
    }

    pub(crate) fn delivery(&self) -> McpDelivery<'_> {
        McpDelivery {
            receipt: self.broker.delivery(),
            call_id: None,
            output: Value::Null,
            notes: Vec::new(),
        }
    }

    pub(crate) async fn handle_rpc(
        &self,
        message: Value,
        delivery: &mut McpDelivery<'_>,
    ) -> DispatchOutcome {
        let Some(obj) = message.as_object() else {
            return DispatchOutcome::Response(jsonrpc_error(
                Value::Null,
                -32600,
                "Invalid Request: expected JSON object.",
            ));
        };
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            let id = obj.get("id").cloned().unwrap_or(Value::Null);
            return DispatchOutcome::Response(jsonrpc_error(
                id,
                -32600,
                "Invalid Request: jsonrpc must be '2.0'.",
            ));
        }
        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            return DispatchOutcome::Accepted;
        };
        let id = obj.get("id").cloned();
        let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

        if id.is_none() || id == Some(Value::Null) {
            return DispatchOutcome::Accepted;
        }
        let id = id.unwrap();

        let result = match method {
            "initialize" => Ok(handle_initialize(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(self.tools_list()),
            "tools/call" => self.handle_tools_call(&params, delivery).await,
            other => Err((-32601, format!("Method '{other}' is not supported."))),
        };

        match result {
            Ok(payload) => DispatchOutcome::Response(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": payload,
            })),
            Err((code, msg)) => DispatchOutcome::Response(jsonrpc_error(id, code, &msg)),
        }
    }

    pub(crate) fn tools_list(&self) -> Value {
        let state = self
            .state
            .read()
            .unwrap_or_else(|poison| poison.into_inner());
        let tools: Vec<Value> = state
            .tools
            .values()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                })
            })
            .collect();
        json!({ "tools": tools })
    }

    async fn handle_tools_call(
        &self,
        params: &Value,
        delivery: &mut McpDelivery<'_>,
    ) -> Result<Value, (i64, String)> {
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return Err((-32602, "Invalid params: missing tool 'name'.".to_owned()));
        };
        let arguments = params
            .get("arguments")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !arguments.is_object() {
            return Err((
                -32602,
                "Invalid params: 'arguments' must be a JSON object.".to_owned(),
            ));
        }

        let target = {
            let state = self
                .state
                .read()
                .unwrap_or_else(|poison| poison.into_inner());
            state
                .tools
                .get(name)
                .map(|descriptor| descriptor.target.clone())
        };

        let Some(target) = target else {
            if let Some(component) = unloaded_component_for_tool(name, &self.enabled_capabilities) {
                return Ok(format_broker_error(json!({
                    "code": "method_denied",
                    "message": format!("Tool '{name}' belongs to component '{component}', which is not loaded yet."),
                    "retryable": true,
                    "next": format!("Call capability_load with id '{component}' before calling '{name}'.")
                })));
            }
            return Err((-32602, format!("Unknown or unavailable tool '{name}'.")));
        };
        let call_id = format!("mcp-{}", uuid::Uuid::new_v4().simple());
        let _ = self
            .events
            .send(McpToolEvent::Started {
                call_id: call_id.clone(),
                name: name.to_owned(),
                input: arguments.clone(),
            })
            .await;
        delivery.call_id = Some(call_id.clone());
        let receipt = &mut delivery.receipt;
        let outcome = match target {
            ToolTarget::Workspace => {
                workspace_mcp::execute_workspace_tool(
                    receipt,
                    &self.workspace_dir,
                    &self.skill_references,
                    name,
                    arguments,
                    Some(&call_id),
                )
                .await
            }
            ToolTarget::CapabilityLoad => {
                self.execute_capability_load(receipt, &arguments, Some(&call_id))
                    .await
            }
            ToolTarget::Broker { method } => receipt
                .call(method, arguments, Some(&call_id))
                .await
                .map(format_broker_success),
            ToolTarget::ExternalMcp {
                server_id,
                mcp_name,
            } => receipt
                .call(
                    ToolMethod::McpCall,
                    json!({
                        "server_id": server_id,
                        "tool_name": mcp_name,
                        "arguments": arguments,
                    }),
                    Some(&call_id),
                )
                .await
                .map(format_broker_success),
        };

        let mut result = match outcome {
            Ok(mcp_result) => mcp_result,
            Err(error_body) => {
                receipt.discard().await;
                format_broker_error(error_body)
            }
        };
        delivery.notes = self.append_host_notes(&mut result);
        delivery.output = result.clone();
        Ok(result)
    }

    async fn execute_capability_load(
        &self,
        delivery: &mut BrokerDelivery<'_>,
        arguments: &Value,
        call_id: Option<&str>,
    ) -> Result<Value, Value> {
        let raw_id = arguments
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                json!({
                    "code": "malformed_request",
                    "message": "Missing required 'id' argument for capability_load.",
                    "retryable": false,
                    "next": ""
                })
            })?;
        let id = raw_id.strip_prefix("connection:").unwrap_or(raw_id);

        if let Some(added_names) = {
            let mut state = self
                .state
                .write()
                .unwrap_or_else(|poison| poison.into_inner());
            let policy = self.broker.policy().clone();
            let AdapterState {
                ref mut tools,
                ref mut loaded_components,
            } = *state;
            activate_component_tools(
                &policy,
                &self.enabled_capabilities,
                loaded_components,
                tools,
                id,
            )
        } {
            if !added_names.is_empty() {
                self.notify_tools_changed();
            }
            return Ok(format_broker_success(json!({
                "loaded": id,
                "tools": added_names,
            })));
        }

        // Fall back to dynamic MCP connection / server id through `mcp.connect`.
        let connect_result = delivery
            .call(ToolMethod::McpConnect, json!({ "server_id": id }), call_id)
            .await?;

        let server_id = connect_result
            .get("server_id")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_owned();
        let mut added_names = Vec::new();
        if let Some(tool_cards) = connect_result.get("tools").and_then(Value::as_array) {
            let mut state = self
                .state
                .write()
                .unwrap_or_else(|poison| poison.into_inner());
            for card in tool_cards {
                let Some(card_name) = card.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let mcp_name = card
                    .get("mcp_name")
                    .and_then(Value::as_str)
                    .unwrap_or(card_name)
                    .to_owned();
                let description = card
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let input_schema = card
                    .get("inputSchema")
                    .or_else(|| card.get("parameters"))
                    .cloned()
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                let descriptor = descriptor_from_external(&McpConnectionTool {
                    name: card_name.to_owned(),
                    server_id: server_id.clone(),
                    mcp_name,
                    description,
                    input_schema,
                });
                added_names.push(card_name.to_owned());
                state.tools.insert(card_name.to_owned(), descriptor);
            }
        }
        if !added_names.is_empty() {
            self.notify_tools_changed();
        }
        Ok(format_broker_success(connect_result))
    }

    fn notify_tools_changed(&self) {
        let note = json!({
            "jsonrpc": "2.0",
            "method": "notifications/tools/list_changed"
        })
        .to_string();
        let _ = self.notifications.send(note);
    }

    pub(crate) fn offers_tool(&self, name: &str) -> bool {
        self.state
            .read()
            .is_ok_and(|state| state.tools.contains_key(name))
    }

    #[cfg(all(test, unix))]
    pub(crate) fn registered_tool_names(&self) -> Vec<String> {
        let state = self
            .state
            .read()
            .unwrap_or_else(|poison| poison.into_inner());
        state.tools.keys().cloned().collect()
    }
}

fn handle_initialize(params: &Value) -> Value {
    let requested = params
        .get("protocolVersion")
        .and_then(Value::as_str)
        .filter(|version| SUPPORTED_PROTOCOL_VERSIONS.contains(version))
        .unwrap_or(DEFAULT_PROTOCOL_VERSION);
    json!({
        "protocolVersion": requested,
        "capabilities": {
            "tools": {
                "listChanged": true
            }
        },
        "serverInfo": {
            "name": "loupist",
            "version": env!("CARGO_PKG_VERSION")
        }
    })
}

fn format_broker_success(payload: Value) -> Value {
    let text = match &payload {
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| "{}".to_owned()),
    };
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    })
}

fn format_broker_error(error_body: Value) -> Value {
    let text = serde_json::to_string(&error_body).unwrap_or_else(|_| {
        "{\"code\":\"execution_failed\",\"message\":\"Tool call failed.\"}".to_owned()
    });
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": true
    })
}

fn jsonrpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}
