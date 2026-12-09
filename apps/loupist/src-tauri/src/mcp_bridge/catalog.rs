//! Active Loupist tool catalog construction for the MCP server bridge.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::broker::{
    tools::{AgentToolSpec, ToolPermission, TOOL_CATALOG},
    ToolMethod, ToolPolicy,
};

use super::{workspace_mcp, McpConnectionTool};

/// Model-visible MCP tool descriptor exposed by `tools/list`.
#[derive(Clone, Debug)]
pub(crate) struct McpToolDescriptor {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub target: ToolTarget,
}

#[derive(Clone, Debug)]
pub(crate) enum ToolTarget {
    /// Static host broker method defined in `agent/tool-catalog.json`.
    Broker { method: ToolMethod },
    /// Brokered native workspace tool (`read`, `write`, `edit`, `ls`, `find`, `grep`).
    Workspace,
    /// Dynamically activates an enabled on-demand component or connects an MCP server.
    CapabilityLoad,
    /// Dynamic custom/marketplace MCP tool invoked via `ToolMethod::McpCall`.
    ExternalMcp { server_id: String, mcp_name: String },
}

pub(crate) fn initial_descriptors(
    policy: &ToolPolicy,
    enabled_capabilities: &BTreeSet<String>,
    _preloaded_capabilities: &BTreeSet<String>,
    initial_mcp_tools: &[McpConnectionTool],
) -> (BTreeMap<String, McpToolDescriptor>, BTreeSet<String>) {
    let mut loaded_components = BTreeSet::new();
    for spec in &TOOL_CATALOG.components {
        if enabled_capabilities.contains(&spec.id) {
            loaded_components.insert(spec.id.clone());
        }
    }

    let mut tools = BTreeMap::new();
    for tool in workspace_mcp::workspace_tool_descriptors() {
        tools.insert(tool.name.clone(), tool);
    }

    let capability_load = capability_load_descriptor();
    tools.insert(capability_load.name.clone(), capability_load);

    let mcp_call = mcp_call_descriptor();
    tools.insert(mcp_call.name.clone(), mcp_call);

    for spec in &TOOL_CATALOG.tools {
        let Some(method_name) = spec.method.as_deref() else {
            continue;
        };
        let Some(method) = ToolMethod::parse(method_name) else {
            continue;
        };
        if !permission_allows(policy, spec.permission) {
            continue;
        }
        let component_active = match spec.component.as_deref() {
            None => true,
            Some(component) => loaded_components.contains(component),
        };
        if !component_active {
            continue;
        }
        let descriptor = descriptor_from_spec(spec, method);
        tools.insert(descriptor.name.clone(), descriptor);
    }

    for ext in initial_mcp_tools {
        let descriptor = descriptor_from_external(ext);
        tools.insert(descriptor.name.clone(), descriptor);
    }

    (tools, loaded_components)
}

/// Activates all tools belonging to `component_id` if enabled for this turn.
/// Returns newly added tool descriptors (empty if already loaded or not enabled).
pub(crate) fn activate_component_tools(
    policy: &ToolPolicy,
    enabled_capabilities: &BTreeSet<String>,
    loaded_components: &mut BTreeSet<String>,
    tools: &mut BTreeMap<String, McpToolDescriptor>,
    component_id: &str,
) -> Option<Vec<String>> {
    let exists = TOOL_CATALOG
        .components
        .iter()
        .any(|component| component.id == component_id);
    if !exists || !enabled_capabilities.contains(component_id) {
        return None;
    }
    if !loaded_components.insert(component_id.to_owned()) {
        return Some(Vec::new());
    }
    let mut added = Vec::new();
    for spec in &TOOL_CATALOG.tools {
        if spec.component.as_deref() != Some(component_id) {
            continue;
        }
        let Some(method_name) = spec.method.as_deref() else {
            continue;
        };
        let Some(method) = ToolMethod::parse(method_name) else {
            continue;
        };
        if !permission_allows(policy, spec.permission) {
            continue;
        }
        let descriptor = descriptor_from_spec(spec, method);
        added.push(descriptor.name.clone());
        tools.insert(descriptor.name.clone(), descriptor);
    }
    Some(added)
}

/// Checks if an inactive tool name belongs to an enabled-but-unloaded component.
pub(crate) fn unloaded_component_for_tool(
    tool_name: &str,
    enabled_capabilities: &BTreeSet<String>,
) -> Option<&'static str> {
    let spec = TOOL_CATALOG.tools.iter().find(|t| t.name == tool_name)?;
    let component = spec.component.as_deref()?;
    if enabled_capabilities.contains(component) {
        Some(component)
    } else {
        None
    }
}

pub(crate) fn descriptor_from_external(ext: &McpConnectionTool) -> McpToolDescriptor {
    McpToolDescriptor {
        name: ext.name.clone(),
        description: ext.description.clone(),
        input_schema: normalize_object_schema(ext.input_schema.clone()),
        target: ToolTarget::ExternalMcp {
            server_id: ext.server_id.clone(),
            mcp_name: ext.mcp_name.clone(),
        },
    }
}

fn descriptor_from_spec(spec: &AgentToolSpec, method: ToolMethod) -> McpToolDescriptor {
    McpToolDescriptor {
        name: spec.name.clone(),
        description: spec
            .description
            .clone()
            .or_else(|| spec.label.clone())
            .unwrap_or_else(|| spec.name.clone()),
        input_schema: spec
            .parameters
            .clone()
            .map(normalize_object_schema)
            .unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
        target: ToolTarget::Broker { method },
    }
}

fn capability_load_descriptor() -> McpToolDescriptor {
    let spec = TOOL_CATALOG
        .tools
        .iter()
        .find(|t| t.name == "capability_load");
    let description = spec.and_then(|s| s.description.clone()).unwrap_or_else(|| {
        "Load a data connection or on-demand tool pack by its exact id before using its tools."
            .to_owned()
    });
    McpToolDescriptor {
        name: "capability_load".to_owned(),
        description,
        input_schema: json!({
            "type": "object",
            "properties": {
                "id": {
                    "type": "string",
                    "description": "Exact component or connection id from the runtime index."
                }
            },
            "required": ["id"],
            "additionalProperties": false
        }),
        target: ToolTarget::CapabilityLoad,
    }
}

fn mcp_call_descriptor() -> McpToolDescriptor {
    McpToolDescriptor {
        name: "mcp_call".to_owned(),
        description: "Invoke a tool provided by a connected external or OpenBB MCP data connection returned by capability_load.".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "server_id": {
                    "type": "string",
                    "description": "Connected MCP server or connection id."
                },
                "tool_name": {
                    "type": "string",
                    "description": "Exact tool name returned by capability_load for that server."
                },
                "arguments": {
                    "type": "object",
                    "description": "JSON arguments object for the target MCP tool."
                }
            },
            "required": ["server_id", "tool_name"],
            "additionalProperties": false
        }),
        target: ToolTarget::Broker {
            method: ToolMethod::McpCall,
        },
    }
}

fn permission_allows(policy: &ToolPolicy, permission: ToolPermission) -> bool {
    match permission {
        ToolPermission::Always => true,
        ToolPermission::MemoryRead => policy.use_memory,
        ToolPermission::MemoryWrite => policy.propose_memory_updates,
    }
}

fn normalize_object_schema(mut schema: Value) -> Value {
    if let Some(obj) = schema.as_object_mut() {
        obj.entry("type".to_owned())
            .or_insert_with(|| Value::String("object".to_owned()));
        obj.entry("properties".to_owned())
            .or_insert_with(|| json!({}));
        schema
    } else {
        json!({ "type": "object", "properties": {} })
    }
}
