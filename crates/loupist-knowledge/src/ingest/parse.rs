use crate::{Error, Result};
use csv_core::{ReadFieldResult, Reader};
use serde::{
    de::{MapAccess, Visitor},
    Deserializer,
};
use serde_json::value::RawValue;
use std::{collections::BTreeMap, fmt};

#[derive(Clone, Debug)]
pub(super) struct Cell {
    pub text: String,
    pub start: usize,
    pub end: usize,
    pub pointer: String,
}
#[derive(Default)]
pub(super) struct Row {
    pub cells: BTreeMap<String, Cell>,
    pub pointer: String,
    pub number: usize,
    pub ambiguous: bool,
}
impl Row {
    pub fn get(&self, k: &str) -> Option<&str> {
        self.cells
            .get(k)
            .map(|v| v.text.as_str())
            .filter(|v| !v.trim().is_empty() && v.trim() == *v)
    }
}
const MAX_ROWS: usize = 100_000;
fn csv(input: &str, offset: usize) -> Result<Vec<Row>> {
    let mut reader = Reader::new();
    let mut pos = offset;
    let mut rows = Vec::new();
    let mut names = Vec::<String>::new();
    let mut fields = Vec::new();
    let mut out = [0u8; 8192];
    let bytes = input.as_bytes();
    loop {
        let begin = pos;
        let (state, n, len) = reader.read_field(&bytes[pos..], &mut out);
        pos += n;
        let record = match state {
            ReadFieldResult::End if fields.is_empty() => break,
            ReadFieldResult::Field { record_end } => record_end,
            ReadFieldResult::InputEmpty
                if n > 0
                    && reader.read_field(&[], &mut out[len..]).0
                        == ReadFieldResult::Field { record_end: true } =>
            {
                true
            }
            _ => return Err(Error::Invalid),
        };
        let raw = &input[begin..pos];
        let start = pos - raw.len();
        let raw = raw.strip_suffix([',', '\r', '\n']).unwrap_or(raw);
        let value = std::str::from_utf8(&out[..len]).map_err(|_| Error::Invalid)?;
        let quoted = raw.starts_with('"');
        if quoted {
            if raw.len() < 2
                || !raw.ends_with('"')
                || raw[1..raw.len() - 1] != value.replace('"', "\"\"")
            {
                return Err(Error::Invalid);
            }
        } else if value != raw || raw.contains(['"', ';', '\t', '|']) {
            return Err(Error::Invalid);
        }
        fields.push(Cell {
            text: value.into(),
            start: start + usize::from(quoted),
            end: start + raw.len() - usize::from(quoted),
            pointer: String::new(),
        });
        if fields.len() > 128 || rows.len() >= MAX_ROWS {
            return Err(Error::Invalid);
        }
        if !record {
            continue;
        }
        if bytes.get(pos.wrapping_sub(1)) == Some(&b'\r') && bytes.get(pos) == Some(&b'\n') {
            pos += 1;
        }
        if names.is_empty() {
            let prices = fields.iter().any(|c| super::price_key(&c.text));
            for mut cell in fields.drain(..) {
                if prices {
                    cell.text = cell.text.trim().to_ascii_lowercase();
                }
                if cell.text.trim() != cell.text
                    || cell.text.is_empty()
                    || names.contains(&cell.text)
                {
                    return Err(Error::Invalid);
                }
                names.push(cell.text)
            }
            if names.len() < 2 {
                return Err(Error::Invalid);
            }
        } else {
            let ambiguous = fields.len() != names.len();
            if ambiguous && !names.iter().any(|name| super::price_key(name)) {
                return Err(Error::Invalid);
            }
            rows.push(Row {
                ambiguous,
                cells: names.iter().cloned().zip(fields.drain(..)).collect(),
                number: rows.len() + 2,
                ..Row::default()
            });
        }
    }
    Ok(rows)
}

type Object<'a> = BTreeMap<String, &'a RawValue>;
struct Unique;
impl<'de> Visitor<'de> for Unique {
    type Value = Object<'de>;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("unique keys")
    }
    fn visit_map<M: MapAccess<'de>>(
        self,
        mut map: M,
    ) -> std::result::Result<Self::Value, M::Error> {
        let mut obj = Object::new();
        while let Some((key, val)) = map.next_entry()? {
            if obj.insert(key, val).is_some() || obj.len() > 128 {
                return Err(serde::de::Error::custom("invalid object"));
            }
        }
        Ok(obj)
    }
}

struct Walker<'a> {
    input: &'a str,
    rows: Vec<Row>,
    budget: usize,
}
impl Walker<'_> {
    fn walk(&mut self, raw: &RawValue, path: String, mut row: Row, depth: usize) -> Result<()> {
        if depth > 20 || self.rows.len() >= MAX_ROWS || path.len() > 2048 {
            return Err(Error::Invalid);
        }
        let mut children = vec![];
        if raw.get().starts_with('[') {
            let array: Vec<&RawValue> =
                serde_json::from_str(raw.get()).map_err(|_| Error::Invalid)?;
            if array.len() > MAX_ROWS {
                return Err(Error::Invalid);
            }
            for (i, item) in array.into_iter().enumerate() {
                children.push((format!("{path}/{i}"), item));
            }
        } else if raw.get().starts_with('{') {
            let obj = serde_json::Deserializer::from_str(raw.get())
                .deserialize_map(Unique)
                .map_err(|_| Error::Invalid)?;
            for (key, v) in obj {
                let pointer = format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
                if v.get().starts_with(['{', '[']) {
                    children.push((pointer, v));
                    continue;
                }
                let quoted = v.get().starts_with('"');
                let text = if quoted {
                    serde_json::from_str::<String>(v.get()).map_err(|_| Error::Invalid)?
                } else if v.get() == "null"
                    && matches!(
                        key.to_ascii_lowercase().as_str(),
                        "open" | "low" | "high" | "volume"
                    )
                {
                    String::new()
                } else {
                    v.get().to_string()
                };
                let index = v.get().as_ptr() as usize - self.input.as_ptr() as usize;
                let cell = Cell {
                    text,
                    start: index + usize::from(quoted),
                    end: index + v.get().len() - usize::from(quoted),
                    pointer,
                };
                if row.cells.contains_key(&key) {
                    row.ambiguous = true
                }
                row.cells.insert(key, cell);
            }
        } else {
            row.ambiguous = true;
            row.cells.insert(
                "item".into(),
                Cell {
                    text: raw.get().into(),
                    start: 0,
                    end: 0,
                    pointer: path.clone(),
                },
            );
        }
        if children.is_empty() {
            row.pointer = path;
            row.number = self.rows.len() + 1;
            self.rows.push(row);
        } else {
            let values: BTreeMap<_, _> = row
                .cells
                .extract_if(.., |k, _| !super::figure_dimension(k) && k != "timestamp")
                .collect();
            if !values.is_empty() {
                // Preserve parent values once at their own path and force a preview-only batch.
                self.rows.push(Row {
                    cells: values,
                    pointer: path,
                    number: self.rows.len() + 1,
                    ambiguous: true,
                });
            }
            let size: usize = row
                .cells
                .iter()
                .map(|(k, v)| k.len() + v.text.len() + v.pointer.len() + 32)
                .sum();
            for (pointer, v) in children {
                self.budget = self
                    .budget
                    .checked_sub(size + pointer.len())
                    .ok_or(Error::Invalid)?;
                self.walk(
                    v,
                    pointer,
                    Row {
                        cells: row.cells.clone(),
                        ambiguous: row.ambiguous,
                        ..Row::default()
                    },
                    depth + 1,
                )?;
            }
        }
        Ok(())
    }
}
pub(super) fn parse(input: &str) -> Result<Vec<Row>> {
    if input.len() > 16 * 1024 * 1024 || input.contains('\0') {
        return Err(Error::Invalid);
    }
    let data = input.strip_prefix('\u{feff}').unwrap_or(input);
    let rows = if data.trim_start().starts_with(['[', '{']) {
        let raw = serde_json::from_str::<&RawValue>(data).map_err(|_| Error::Invalid)?;
        let mut walker = Walker {
            input,
            rows: vec![],
            budget: 64 * 1024 * 1024,
        };
        walker.walk(raw, String::new(), Row::default(), 0)?;
        walker.rows
    } else {
        csv(input, input.len() - data.len())?
    };
    if rows.is_empty() {
        return Err(Error::Invalid);
    }
    Ok(rows)
}

pub struct JsonBlockRenderer;
impl JsonBlockRenderer {
    pub(super) fn render(rows: &[Row]) -> Vec<String> {
        fn escape(s: &str) -> String {
            s.replace('\\', "\\\\")
                .replace('|', "\\|")
                .replace(['\r', '\n'], " ")
                .replace('<', "&lt;")
        }
        rows.chunks(24)
            .map(|chunk| {
                let mut block = String::new();
                for row in chunk {
                    block.push_str(&format!(
                        "**{}** \u{00b7} `{}`\n\n| Field | Value |\n| :--- | :--- |\n",
                        row.number,
                        escape(&row.pointer)
                    ));
                    for (key, cell) in &row.cells {
                        block.push_str(&format!("| {} | {} |\n", escape(key), escape(&cell.text)));
                    }
                    block.push('\n');
                }
                block
            })
            .collect()
    }
}
