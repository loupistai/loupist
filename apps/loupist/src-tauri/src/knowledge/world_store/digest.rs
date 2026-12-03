use sha2::{Digest as _, Sha256};

use super::log::Change;
use super::{KnowledgeError, KnowledgeResult};

#[derive(Default, Debug, PartialEq, Eq)]
pub(in crate::knowledge) struct Digest([u8; 32]);

impl Digest {
    pub(in crate::knowledge) fn parse(encoded: &str) -> KnowledgeResult<Self> {
        let mut digest = Self::default();
        hex::decode_to_slice(encoded, &mut digest.0)
            .map_err(|_| KnowledgeError::Invalid("world content digest is invalid"))?;
        Ok(digest)
    }

    pub(in crate::knowledge) fn hex(&self) -> String {
        hex::encode(self.0)
    }

    pub(in crate::knowledge) fn apply(&mut self, changes: &[Change]) {
        for change in changes {
            if let Some(image) = &change.before_json {
                self.move_item(change.kind, &change.object_id, image, true);
            }
            if let Some(image) = &change.after_json {
                self.move_item(change.kind, &change.object_id, image, false);
            }
        }
    }

    pub(super) fn move_item(&mut self, kind: &str, id: &str, image: &str, subtract: bool) {
        if kind == "link_order" {
            return;
        }
        let mut item = Sha256::new();
        item.update(kind);
        item.update([0]);
        item.update(id);
        item.update([0]);
        item.update(image);
        // Subtraction adds the two's complement of the item. The final
        // carry is discarded in either operation.
        let mut carry = u16::from(subtract);
        for (sum, byte) in self.0.iter_mut().zip(item.finalize()).rev() {
            carry += u16::from(*sum) + u16::from(if subtract { !byte } else { byte });
            *sum = carry as u8;
            carry >>= 8;
        }
    }
}
