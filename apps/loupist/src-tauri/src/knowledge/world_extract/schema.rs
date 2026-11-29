//! Response schemas, byte-identical to the Pydantic `model_json_schema()` the
//! worker sent, and strict/lax parsing of model results.
//!
//! Pydantic sorts every schema object's keys except `properties` (field order)
//! and `default`; required fields keep declaration order.

use serde_json::Value;

use super::pyjson::Py;

/// Pydantic's field title: `name.title().replace("_", " ")`.
pub(crate) fn field_title(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut previous_cased = false;
    for ch in name.chars() {
        let cased = ch.is_lowercase() || ch.is_uppercase();
        if cased {
            if previous_cased {
                out.extend(ch.to_lowercase());
            } else {
                out.extend(ch.to_uppercase());
            }
        } else {
            out.push(ch);
        }
        previous_cased = cased;
    }
    out.replace('_', " ").trim().to_string()
}

fn string_field(name: &str, description: &str) -> (String, Py) {
    (
        name.into(),
        Py::dict([
            ("description", Py::str(description)),
            ("title", Py::str(field_title(name))),
            ("type", Py::str("string")),
        ]),
    )
}

fn integer_field(name: &str, description: Option<&str>) -> (String, Py) {
    let mut items = Vec::new();
    if let Some(description) = description {
        items.push(("description", Py::str(description)));
    }
    items.push(("title", Py::str(field_title(name))));
    items.push(("type", Py::str("integer")));
    (name.into(), Py::dict(items))
}

fn integer_list_field(name: &str, description: &str) -> (String, Py) {
    (
        name.into(),
        Py::dict([
            ("description", Py::str(description)),
            ("items", Py::dict([("type", Py::str("integer"))])),
            ("title", Py::str(field_title(name))),
            ("type", Py::str("array")),
        ]),
    )
}

fn optional_string_field(name: &str, description: &str) -> (String, Py) {
    (
        name.into(),
        Py::dict([
            (
                "anyOf",
                Py::List(vec![
                    Py::dict([("type", Py::str("string"))]),
                    Py::dict([("type", Py::str("null"))]),
                ]),
            ),
            ("default", Py::None),
            ("description", Py::str(description)),
            ("title", Py::str(field_title(name))),
        ]),
    )
}

fn model_list_field(name: &str, model: &str, description: Option<&str>) -> (String, Py) {
    let mut items = Vec::new();
    if let Some(description) = description {
        items.push(("description", Py::str(description)));
    }
    items.push((
        "items",
        Py::dict([("$ref", Py::str(format!("#/$defs/{model}")))]),
    ));
    items.push(("title", Py::str(field_title(name))));
    items.push(("type", Py::str("array")));
    (name.into(), Py::dict(items))
}

fn model(
    title: &str,
    properties: Vec<(String, Py)>,
    required: &[&str],
    forbid_extra: bool,
    defs: Vec<(String, Py)>,
) -> Py {
    let mut items = Vec::new();
    if !defs.is_empty() {
        let mut defs = defs;
        defs.sort_by(|left, right| left.0.cmp(&right.0));
        items.push(("$defs", Py::Dict(defs)));
    }
    if forbid_extra {
        items.push(("additionalProperties", Py::Bool(false)));
    }
    items.push(("properties", Py::Dict(properties)));
    if !required.is_empty() {
        items.push(("required", Py::strings(required.iter().copied())));
    }
    items.push(("title", Py::str(title)));
    items.push(("type", Py::str("object")));
    Py::dict(items)
}

pub(crate) fn extracted_entities() -> Py {
    let entity = model(
        "ExtractedEntity",
        vec![
            string_field("name", "Identifying name of a concrete entity, never a quantity, measurement, figure with a unit or sentence. Numbers in named products, securities, tickers, fiscal entities and events are allowed."),
            integer_field(
                "entity_type_id",
                Some("ID of the classified entity type. Must be one of the provided entity_type_id integers."),
            ),
            integer_list_field(
                "episode_indices",
                "List of episode numbers (0-indexed) this entity was extracted from. When processing a single episode, this should be [0].",
            ),
        ],
        &["name", "entity_type_id"],
        false,
        Vec::new(),
    );
    model(
        "ExtractedEntities",
        vec![model_list_field(
            "extracted_entities",
            "ExtractedEntity",
            Some("List of extracted entities"),
        )],
        &["extracted_entities"],
        false,
        vec![("ExtractedEntity".into(), entity)],
    )
}

pub(crate) fn node_resolutions() -> Py {
    let duplicate = model(
        "NodeDuplicate",
        vec![
            integer_field("id", Some("integer id of the entity")),
            string_field(
                "name",
                "Name of the entity. Should be the most complete and descriptive name of the entity. Do not include any JSON formatting in the Entity name such as {}.",
            ),
            integer_field(
                "duplicate_candidate_id",
                Some("candidate_id of the matching EXISTING ENTITY, or -1 if no duplicate exists."),
            ),
        ],
        &["id", "name", "duplicate_candidate_id"],
        false,
        Vec::new(),
    );
    model(
        "NodeResolutions",
        vec![model_list_field(
            "entity_resolutions",
            "NodeDuplicate",
            Some("List of resolved nodes"),
        )],
        &["entity_resolutions"],
        false,
        vec![("NodeDuplicate".into(), duplicate)],
    )
}

pub(crate) fn extracted_edges() -> Py {
    let edge = model(
        "Edge",
        vec![
            string_field(
                "source_entity_name",
                "The name of the source entity from the ENTITIES list",
            ),
            string_field(
                "target_entity_name",
                "The name of the target entity from the ENTITIES list",
            ),
            string_field(
                "relation_type",
                "The type of relationship between the entities, in SCREAMING_SNAKE_CASE (e.g., LICENSES_FROM, AUDITS, REGULATES)",
            ),
            string_field(
                "fact",
                "A natural language description of the relationship between the entities, paraphrased from the source text",
            ),
            optional_string_field(
                "valid_at",
                "When the relationship described by the edge fact began, if the text states it or a relative expression resolves against REFERENCE_TIME; otherwise null. ISO 8601 at the precision the text gives: YYYY, YYYY-MM, YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ",
            ),
            optional_string_field(
                "invalid_at",
                "When the relationship described by the edge fact ended, if the text states it or a relative expression resolves against REFERENCE_TIME; otherwise null. ISO 8601 at the precision the text gives: YYYY, YYYY-MM, YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ",
            ),
            integer_list_field(
                "episode_indices",
                "List of episode numbers (0-indexed) that this fact was derived from. When processing a single episode, this should be [0].",
            ),
        ],
        &[
            "source_entity_name",
            "target_entity_name",
            "relation_type",
            "fact",
        ],
        false,
        Vec::new(),
    );
    model(
        "ExtractedEdges",
        vec![model_list_field("edges", "Edge", None)],
        &["edges"],
        false,
        vec![("Edge".into(), edge)],
    )
}

fn edge_duplicate_model() -> Py {
    model(
        "EdgeDuplicate",
        vec![
            integer_list_field(
                "duplicate_facts",
                "List of idx values of duplicate facts (only from EXISTING FACTS range). Empty list if none.",
            ),
            integer_list_field(
                "contradicted_facts",
                "List of idx values of contradicted facts (from full idx range). Empty list if none.",
            ),
            integer_list_field(
                "same_assertion_facts",
                "List of idx values from contradicted_facts that state the same thing as the NEW FACT with a different value. Empty list if none.",
            ),
        ],
        &["duplicate_facts", "contradicted_facts"],
        false,
        Vec::new(),
    )
}

pub(crate) fn edge_duplicate() -> Py {
    edge_duplicate_model()
}

/// The worker's `EdgeResolutionBatch`: one strict `case_N` per batched request.
pub(crate) fn edge_resolution_batch(cases: usize) -> Py {
    let keys: Vec<String> = (0..cases).map(|index| format!("case_{index}")).collect();
    model(
        "EdgeResolutionBatch",
        keys.iter()
            .map(|key| {
                (
                    key.clone(),
                    Py::dict([("$ref", Py::str("#/$defs/EdgeDuplicate"))]),
                )
            })
            .collect(),
        &keys.iter().map(String::as_str).collect::<Vec<_>>(),
        true,
        vec![("EdgeDuplicate".into(), edge_duplicate_model())],
    )
}

pub(crate) fn summarized_entities() -> Py {
    let summary = model(
        "SummarizedEntity",
        vec![
            string_field("name", "Name of the entity being summarized"),
            string_field("summary", "Updated summary for the entity"),
        ],
        &["name", "summary"],
        false,
        Vec::new(),
    );
    model(
        "SummarizedEntities",
        vec![model_list_field(
            "summaries",
            "SummarizedEntity",
            Some("List of entity summaries. Only include entities that need summary updates."),
        )],
        &["summaries"],
        false,
        vec![("SummarizedEntity".into(), summary)],
    )
}

/// The worker's `CoreAttributeBatch` over the union of one batch's type fields.
pub(crate) fn attribute_batch(fields: &[(String, String)]) -> Py {
    let values = model(
        "CoreAttributeValues",
        fields
            .iter()
            .map(|(name, description)| optional_string_field(name, description))
            .collect(),
        &[],
        false,
        Vec::new(),
    );
    let row = model(
        "CoreAttributeRow",
        vec![
            integer_field("index", None),
            (
                "attributes".into(),
                Py::dict([("$ref", Py::str("#/$defs/CoreAttributeValues"))]),
            ),
        ],
        &["index", "attributes"],
        true,
        Vec::new(),
    );
    model(
        "CoreAttributeBatch",
        vec![model_list_field("entities", "CoreAttributeRow", None)],
        &["entities"],
        true,
        vec![
            ("CoreAttributeRow".into(), row),
            ("CoreAttributeValues".into(), values),
        ],
    )
}

fn enum_field(name: &str, values: &[&str]) -> (String, Py) {
    (
        name.into(),
        Py::dict([
            ("enum", Py::strings(values.iter().copied())),
            ("title", Py::str(field_title(name))),
            ("type", Py::str("string")),
        ]),
    )
}

fn number_field(name: &str, description: &str) -> (String, Py) {
    (
        name.into(),
        Py::dict([
            ("description", Py::str(description)),
            ("title", Py::str(field_title(name))),
            ("type", Py::str("number")),
        ]),
    )
}

fn optional_string(name: &str, description: &str) -> (String, Py) {
    let (name, field) = optional_string_field(name, description);
    let Py::Dict(items) = field else {
        unreachable!("a field is a dict")
    };
    // Nullable but required: the stage reads an explicit null as "not stated".
    (
        name,
        Py::Dict(
            items
                .into_iter()
                .filter(|(key, _)| key != "default")
                .collect(),
        ),
    )
}

/// The figure stage's reply (design 9.8). The prompt
/// (`prompts/structure_figures.{system,user}.txt`) fills two slots:
/// `{{episode_content}}`, the chunk text, and `{{facts}}`, a JSON list of
/// `{"index": n, "fact": proposition}` of at most
/// [`crate::knowledge::world_figures::MAX_FACTS_PER_CALL`] facts. The reply is
/// `{"figures": [row]}` with at most one row per fact index:
/// `index`, `metric` (as stated, at most 80 characters), `period` (as stated),
/// `period_kind`, `period_end` (`YYYY`, `YYYY-MM` or `YYYY-MM-DD`, or null),
/// `basis`, `scope`, `value` (the number as printed, without its scale word),
/// `scale` (the multiplier of the scale word, 1 without one), `unit` and
/// `currency` (an ISO 4217 code, or null). A fact with no row stays
/// unstructured.
pub(crate) fn figure_batch() -> Py {
    use crate::knowledge::world_figures::{Basis, FigureUnit, PeriodKind, Scope};
    let row = model(
        "FigureRow",
        vec![
            integer_field("index", Some("index of the fact in FACTS")),
            string_field("metric", "The measured item exactly as the passage names it"),
            string_field("period", "The period exactly as the passage names it"),
            enum_field("period_kind", PeriodKind::NAMES),
            optional_string(
                "period_end",
                "Last day of the period at the precision the passage gives: YYYY, YYYY-MM or YYYY-MM-DD; null when it does not give one",
            ),
            enum_field("basis", Basis::NAMES),
            enum_field("scope", Scope::NAMES),
            number_field("value", "The number as printed, without its scale word"),
            number_field("scale", "The multiplier of the printed scale word; 1 without one"),
            enum_field("unit", FigureUnit::NAMES),
            optional_string("currency", "ISO 4217 code of the amount's currency; null for none"),
        ],
        &[
            "index",
            "metric",
            "period",
            "period_kind",
            "period_end",
            "basis",
            "scope",
            "value",
            "scale",
            "unit",
            "currency",
        ],
        true,
        Vec::new(),
    );
    model(
        "FigureBatch",
        vec![model_list_field("figures", "FigureRow", None)],
        &["figures"],
        true,
        vec![("FigureRow".into(), row)],
    )
}

use crate::knowledge::world_figures::FigureProposal;

fn lax_number(value: &Value) -> Result<f64, Invalid> {
    let number = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    };
    number
        .filter(|number| number.is_finite())
        .ok_or(Invalid("number is invalid"))
}

fn named<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T, Invalid> {
    serde_json::from_value(value.clone()).map_err(|_| Invalid("value is not allowed"))
}

fn nullable_str(value: &Value) -> Result<Option<String>, Invalid> {
    match value {
        Value::Null => Ok(None),
        other => lax_str(other).map(Some),
    }
}

fn figure_row(item: &Value, facts: usize) -> Result<FigureProposal, Invalid> {
    let index = usize::try_from(lax_int(field(item, "index")?)?)
        .ok()
        .filter(|index| *index < facts)
        .ok_or(Invalid("index is out of range"))?;
    Ok(FigureProposal {
        index,
        metric: lax_str(field(item, "metric")?)?,
        period: lax_str(field(item, "period")?)?,
        period_kind: named(field(item, "period_kind")?)?,
        period_end: nullable_str(field(item, "period_end")?)?,
        basis: named(field(item, "basis")?)?,
        scope: named(field(item, "scope")?)?,
        value: lax_number(field(item, "value")?)?,
        scale: lax_number(field(item, "scale")?)?,
        unit: named(field(item, "unit")?)?,
        currency: nullable_str(field(item, "currency")?)?,
    })
}

/// The readable rows of a figure reply over `facts` facts. A row that does
/// not read, or names a fact another row also names, is left out: that fact
/// stays unstructured and the others keep theirs.
pub(crate) fn parse_figure_batch(value: &Value, facts: usize) -> Vec<FigureProposal> {
    let Ok(items) = field(value, "figures").and_then(objects) else {
        return Vec::new();
    };
    let rows: Vec<FigureProposal> = items
        .iter()
        .filter_map(|item| figure_row(item, facts).ok())
        .collect();
    rows.iter()
        .filter(|row| rows.iter().filter(|other| other.index == row.index).count() == 1)
        .cloned()
        .collect()
}

// --- Parsing ------------------------------------------------------------------

/// A model result Pydantic would reject. The worker reported it as a failed
/// ingest; no retry is attempted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Invalid(pub &'static str);

/// Pydantic's lax `int` in Python mode: ints, bools, integral floats and
/// integer strings.
pub(crate) fn lax_int(value: &Value) -> Result<i64, Invalid> {
    match value {
        Value::Number(number) => {
            if let Some(value) = number.as_i64() {
                return Ok(value);
            }
            let float = number.as_f64().ok_or(Invalid("integer is invalid"))?;
            if float.fract() == 0.0 && float.is_finite() && float.abs() < 9.2e18 {
                Ok(float as i64)
            } else {
                Err(Invalid("integer is invalid"))
            }
        }
        Value::Bool(value) => Ok(i64::from(*value)),
        Value::String(text) => text
            .trim()
            .replace('_', "")
            .parse::<i64>()
            .map_err(|_| Invalid("integer is invalid")),
        _ => Err(Invalid("integer is invalid")),
    }
}

pub(crate) fn strict_int(value: &Value) -> Result<i64, Invalid> {
    value.as_i64().ok_or(Invalid("integer is invalid"))
}

pub(crate) fn lax_str(value: &Value) -> Result<String, Invalid> {
    value
        .as_str()
        .map(str::to_string)
        .ok_or(Invalid("string is invalid"))
}

pub(crate) fn field<'a>(object: &'a Value, key: &str) -> Result<&'a Value, Invalid> {
    object
        .as_object()
        .ok_or(Invalid("object is invalid"))?
        .get(key)
        .ok_or(Invalid("required field is missing"))
}

pub(crate) fn lax_int_list(value: &Value) -> Result<Vec<i64>, Invalid> {
    value
        .as_array()
        .ok_or(Invalid("list is invalid"))?
        .iter()
        .map(lax_int)
        .collect()
}

pub(crate) fn strict_int_list(value: &Value) -> Result<Vec<i64>, Invalid> {
    value
        .as_array()
        .ok_or(Invalid("list is invalid"))?
        .iter()
        .map(strict_int)
        .collect()
}

pub(crate) fn objects(value: &Value) -> Result<&[Value], Invalid> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or(Invalid("list is invalid"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_follow_python_title_case() {
        assert_eq!(field_title("entity_type_id"), "Entity Type Id");
        assert_eq!(field_title("price2x_ratio"), "Price2X Ratio");
        assert_eq!(field_title("original_name"), "Original Name");
    }
}
