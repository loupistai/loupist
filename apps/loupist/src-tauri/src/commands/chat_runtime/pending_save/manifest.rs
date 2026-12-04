//! Check collection sizes before serde allocates typed vectors from a closed folder.
use serde::de::{self, Deserialize, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use std::fmt;

struct Shape;

impl<'de> Deserialize<'de> for Shape {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Self)
    }
}

impl<'de> Visitor<'de> for Shape {
    type Value = Self;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a bounded Memory manifest")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self, A::Error> {
        for _ in 0..super::MAX_ITEMS {
            if seq.next_element::<Shape>()?.is_none() {
                return Ok(self);
            }
        }
        if seq.next_element::<IgnoredAny>()?.is_some() {
            return Err(de::Error::custom("too many Memory manifest entries"));
        }
        Ok(self)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self, A::Error> {
        for _ in 0..super::MAX_ITEMS {
            if map.next_key::<IgnoredAny>()?.is_none() {
                return Ok(self);
            }
            map.next_value::<Shape>()?;
        }
        if map.next_key::<IgnoredAny>()?.is_some() {
            return Err(de::Error::custom("too many Memory manifest fields"));
        }
        Ok(self)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_unit<E>(self) -> Result<Self, E> {
        Ok(self)
    }
}

pub(super) fn check(bytes: &[u8]) -> Result<(), super::CommandError> {
    serde_json::from_slice::<Shape>(bytes)
        .map(|_| ())
        .map_err(|_| super::invalid())
}

pub(super) fn decode(bytes: &[u8]) -> Result<super::StoredManifest, super::CommandError> {
    check(bytes)?;
    serde_json::from_slice(bytes).map_err(|_| super::invalid())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_nested_collection_is_checked_before_allocating_the_typed_manifest() {
        let mut items = vec![0; super::super::MAX_ITEMS];
        let encode = |rows: &[i32]| {
            serde_json::to_vec(&serde_json::json!({"plan":{"filings":[{"deltas":rows}]}})).unwrap()
        };
        assert!(serde_json::from_slice::<Shape>(&encode(&items)).is_ok());
        items.push(0);
        assert!(serde_json::from_slice::<Shape>(&encode(&items)).is_err());
    }
}
