import type Database from '../../sqlite/sync-database'
import formats from '../../../shared/loupist/upgrade/formats.json'
import { executionSchema, executionId, initializeExecution, verifyRuns } from '../execution-format'
import { runReceipt } from '../receipts'
import { checkFormat, verifyCatalog } from '../sqlite-format'

const predecessor = {
  ...executionSchema,
  rule_state: 'CREATE TABLE rule_state(rule TEXT PRIMARY KEY, state TEXT NOT NULL)',
  occurrences: `CREATE TABLE occurrences(
    request TEXT PRIMARY KEY NOT NULL, rule TEXT NOT NULL, seq INTEGER NOT NULL,
    reason TEXT NOT NULL, run TEXT
  )`,
  activations: `CREATE TABLE activations(
    run TEXT PRIMARY KEY, rule TEXT NOT NULL, target TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('unknown','running','settled'))
  )`,
  active_targets: 'CREATE INDEX active_targets ON activations(target,state)',
  knowledge_stages: `CREATE TABLE knowledge_stages(
    owner TEXT NOT NULL, request TEXT NOT NULL, audience TEXT NOT NULL, draft TEXT,
    binding TEXT NOT NULL, PRIMARY KEY(owner, request), UNIQUE(audience, draft)
  )`,
  knowledge_decisions: `CREATE TABLE knowledge_decisions(
    seq INTEGER PRIMARY KEY, application TEXT NOT NULL UNIQUE, audience TEXT NOT NULL,
    draft TEXT NOT NULL, decision TEXT NOT NULL
  )`,
  knowledge_history: 'CREATE INDEX knowledge_history ON knowledge_decisions(audience, draft, seq)',
  knowledge_resolutions: `CREATE TABLE knowledge_resolutions(
    address TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL
  )`,
  knowledge_resolution_versions: `CREATE TABLE knowledge_resolution_versions(
    slot TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL
  )`
}

export function upgradeRuns(db: Database) {
  const version = db.pragma('user_version', { simple: true })
  if (version !== formats.execution) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const application = db.pragma('application_id', { simple: true })
      const partial = version === 0 && application === 0
      checkFormat(partial || (version === 1 && application === executionId))
      const present = verifyCatalog(db, predecessor, partial)
      if (partial && !present.has('active_targets')) {
        const order = Object.keys(predecessor)
        checkFormat(present.size < 5)
        for (const name of order.slice(0, present.size)) {
          checkFormat(present.has(name) && !db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())
        }
      } else {
        checkFormat(
          ['runs', 'rule_state', 'occurrences', 'activations'].every((name) => present.has(name))
        )
        checkFormat(
          present.has('knowledge_stages') === present.has('knowledge_decisions') &&
            present.has('knowledge_stages') === present.has('knowledge_history')
        )
        checkFormat(
          present.has('knowledge_resolutions') === present.has('knowledge_resolution_versions')
        )
      }
      if (!present.has('runs')) {
        db.exec(executionSchema.runs)
      }
      for (const [name, sql] of Object.entries(predecessor)) {
        if (name !== 'runs' && present.has(name) && sql.startsWith('CREATE TABLE')) {
          db.exec(`DROP TABLE ${name}`)
        }
      }
      verifyCatalog(db, executionSchema, false)
      verifyRuns(db, (input) => runReceipt.parse(input))
      db.exec(
        `PRAGMA application_id=${executionId}; PRAGMA user_version=${formats.execution}; COMMIT`
      )
    } finally {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
    }
  } else {
    initializeExecution(db, (input) => runReceipt.parse(input))
  }
}
