-- Support rehearsal for a snapshot-backed Knowledge 15 copy.
BEGIN IMMEDIATE;

DROP TABLE knowledge_world_identity_claims;
DROP TABLE knowledge_world_identity_log;
DROP TABLE knowledge_world_checkpoints;
DROP TABLE knowledge_world_row_log;
DROP TABLE knowledge_world_revisions;
DROP TABLE knowledge_world_dependencies;
DROP TABLE knowledge_world_witnesses;
DROP TABLE knowledge_world_links;
DROP TABLE knowledge_world_annotations;

ALTER TABLE knowledge_world_tables_state DROP COLUMN projection;
ALTER TABLE knowledge_world_tables_state DROP COLUMN content_digest;
ALTER TABLE knowledge_world_tables_state DROP COLUMN seq;
ALTER TABLE knowledge_world_tables_state DROP COLUMN store;
ALTER TABLE knowledge_world_claims DROP COLUMN assertion_json;

UPDATE knowledge_schema SET version = 14 WHERE id = 1 AND version = 15;
COMMIT;
