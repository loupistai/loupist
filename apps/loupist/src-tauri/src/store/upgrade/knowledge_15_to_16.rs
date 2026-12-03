//! Preserve non-World revision membership across publications. World history
//! remains in its sequenced checkpoints and row log.
use rusqlite::Transaction;

use super::StoreResult;

pub(crate) const MEMBERSHIP: &str = "
CREATE TABLE knowledge_read_generations (
    loupist_id TEXT PRIMARY KEY NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 0),
    incarnation TEXT NOT NULL
) STRICT;
CREATE TABLE knowledge_revision_intervals (
    record_id TEXT NOT NULL REFERENCES knowledge_records(record_id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES knowledge_record_revisions(revision_id) ON DELETE CASCADE,
    first_generation INTEGER NOT NULL CHECK (first_generation >= 0),
    end_generation INTEGER CHECK (end_generation > first_generation),
    lens_log_end INTEGER,
    lens_projection TEXT,
    PRIMARY KEY (record_id, revision_id)
) STRICT;
CREATE UNIQUE INDEX knowledge_revision_current ON knowledge_revision_intervals(record_id)
    WHERE end_generation IS NULL;
CREATE INDEX knowledge_revision_window ON knowledge_revision_intervals(record_id, first_generation);
CREATE INDEX knowledge_revision_by_record ON knowledge_record_revisions(record_id, revision_digest);
CREATE TABLE knowledge_read_positions (
    world_record_id TEXT NOT NULL, seq INTEGER NOT NULL, revision_id TEXT NOT NULL,
    episodes INTEGER NOT NULL, deliveries INTEGER NOT NULL, growth INTEGER NOT NULL,
    captures INTEGER NOT NULL, spans INTEGER NOT NULL, generation INTEGER NOT NULL,
    PRIMARY KEY(world_record_id,seq),
    FOREIGN KEY(world_record_id,seq) REFERENCES knowledge_world_revisions(world_record_id,seq) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER knowledge_world_read_position BEFORE DELETE ON knowledge_record_heads
BEGIN
    INSERT OR IGNORE INTO knowledge_read_positions
    SELECT s.world_record_id,s.seq,s.revision_id,
        (SELECT coalesce(max(rowid),0) FROM knowledge_world_episodes),
        (SELECT coalesce(max(rowid),0) FROM knowledge_world_deliveries),
        (SELECT coalesce(max(rowid),0) FROM knowledge_growth_events),
        (SELECT coalesce(max(rowid),0) FROM knowledge_source_captures),
        (SELECT coalesce(max(rowid),0) FROM knowledge_source_spans),g.generation
    FROM knowledge_world_tables_state s JOIN knowledge_records r ON r.record_id=s.world_record_id
    JOIN knowledge_read_generations g ON g.loupist_id=r.owner_loupist_id
    JOIN knowledge_world_revisions v ON v.world_record_id=s.world_record_id AND v.seq=s.seq AND v.revision_id=s.revision_id
    WHERE s.world_record_id=OLD.record_id AND s.revision_id=OLD.revision_id;
END;
CREATE TRIGGER knowledge_head_publish AFTER INSERT ON knowledge_record_heads
BEGIN
    INSERT INTO knowledge_read_generations(loupist_id,generation,incarnation)
        SELECT owner_loupist_id,1,'initial:' || lower(hex(randomblob(16))) FROM knowledge_records
        WHERE record_id = NEW.record_id
        ON CONFLICT(loupist_id) DO UPDATE SET generation = generation + 1;
    UPDATE knowledge_revision_intervals
        SET end_generation = (SELECT g.generation FROM knowledge_read_generations g
                              JOIN knowledge_records r ON r.owner_loupist_id=g.loupist_id
                              WHERE r.record_id=NEW.record_id),
            lens_log_end = (SELECT coalesce(max(rowid),0) FROM knowledge_lens_log WHERE record_id=NEW.record_id)
        WHERE record_id=NEW.record_id AND end_generation IS NULL;
    INSERT INTO knowledge_revision_intervals(record_id,revision_id,first_generation)
        SELECT r.record_id, NEW.revision_id, g.generation FROM knowledge_records r
        JOIN knowledge_read_generations g ON g.loupist_id=r.owner_loupist_id
        WHERE r.record_id=NEW.record_id AND r.kind <> 'world';
END;";

pub(super) fn upgrade(tx: &Transaction<'_>) -> StoreResult<()> {
    // The upgrade driver disables FKs outside the transaction and checks them
    // before commit. Keep rowids stable for existing derivations and preserve
    // the two immutable-row guards on the rebuilt parent.
    tx.execute_batch("
        CREATE TABLE revisions_v16 (
            revision_id TEXT PRIMARY KEY NOT NULL,
            record_id TEXT NOT NULL REFERENCES knowledge_records(record_id) ON DELETE RESTRICT,
            revision_digest TEXT NOT NULL, payload_json TEXT NOT NULL, dependency_json TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
        ) STRICT;")?;
    crate::knowledge::world_store::copy_revisions_for_knowledge_16(tx)?;
    tx.execute_batch("
        DROP TABLE knowledge_record_revisions;
        ALTER TABLE revisions_v16 RENAME TO knowledge_record_revisions;
        CREATE TRIGGER knowledge_record_revisions_no_update BEFORE UPDATE ON knowledge_record_revisions
            BEGIN SELECT RAISE(ABORT, 'immutable'); END;
        CREATE TRIGGER knowledge_record_revisions_no_delete BEFORE DELETE ON knowledge_record_revisions
            BEGIN SELECT RAISE(ABORT,'immutable') WHERE NOT EXISTS (
                SELECT 1 FROM knowledge_erasure WHERE id=1 AND armed=1); END;")?;
    tx.execute_batch(MEMBERSHIP)?;
    tx.execute_batch("
        INSERT INTO knowledge_read_generations
            SELECT owner_loupist_id,0,lower(hex(randomblob(16))) FROM knowledge_records GROUP BY owner_loupist_id;
        -- Keep the legacy identity boundary with each imported Lens head.
        -- World checkpoints and their read positions can expire independently.
        WITH legacy_identity AS (
            SELECT w.owner_loupist_id, MAX(MAX(i.seq, COALESCE(i.undone_seq,0))) AS seq
            FROM knowledge_world_identity_log i JOIN knowledge_records w ON w.record_id=i.world_record_id
            GROUP BY w.owner_loupist_id
        )
        INSERT INTO knowledge_revision_intervals(record_id, revision_id, first_generation, lens_projection)
            SELECT h.record_id,h.revision_id,0,
                CASE WHEN r.kind='lens' THEN json_object('legacyIdentitySeq',COALESCE(i.seq,0)) END
            FROM knowledge_record_heads h JOIN knowledge_records r ON r.record_id=h.record_id
            LEFT JOIN legacy_identity i ON i.owner_loupist_id=r.owner_loupist_id
            WHERE r.kind <> 'world';")?;
    Ok(())
}
