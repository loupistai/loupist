import formats from '../../shared/loupist/upgrade/formats.json'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { time } from '../../shared/rpc-contract/loupist-execution-params'
import type Database from '../sqlite/sync-database'
import { verifyStages, verifyResolutions } from './legacy-knowledge-format'
import type { Run } from './receipts'
import { checkFormat, initializeFormat } from './sqlite-format'

const ruleState = lazyZodSchema(() =>
  z.strictObject({
    seq: time,
    at: time,
    armed: z.boolean(),
    since: time.optional(),
    blocked: z.boolean(),
    until: time
  })
)

const core = {
  runs: `CREATE TABLE runs(
    owner TEXT NOT NULL, request TEXT NOT NULL, run TEXT NOT NULL,
    stop TEXT, receipt TEXT NOT NULL,
    PRIMARY KEY(owner,request), UNIQUE(owner,run), UNIQUE(owner,stop)
  )`,
  rule_state: 'CREATE TABLE rule_state(rule TEXT PRIMARY KEY, state TEXT NOT NULL)',
  occurrences: `CREATE TABLE occurrences(
    request TEXT PRIMARY KEY NOT NULL, rule TEXT NOT NULL, seq INTEGER NOT NULL,
    reason TEXT NOT NULL, run TEXT
  )`,
  activations: `CREATE TABLE activations(
    run TEXT PRIMARY KEY, rule TEXT NOT NULL, target TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('unknown','running','settled'))
  )`,
  active_targets: 'CREATE INDEX active_targets ON activations(target,state)'
}

const stages = {
  knowledge_stages: `CREATE TABLE knowledge_stages(
    owner TEXT NOT NULL, request TEXT NOT NULL, audience TEXT NOT NULL, draft TEXT,
    binding TEXT NOT NULL, PRIMARY KEY(owner, request), UNIQUE(audience, draft)
  )`,
  knowledge_decisions: `CREATE TABLE knowledge_decisions(
    seq INTEGER PRIMARY KEY, application TEXT NOT NULL UNIQUE, audience TEXT NOT NULL,
    draft TEXT NOT NULL, decision TEXT NOT NULL
  )`,
  knowledge_history: 'CREATE INDEX knowledge_history ON knowledge_decisions(audience, draft, seq)'
}

const resolutions = {
  knowledge_resolutions: `CREATE TABLE knowledge_resolutions(
    address TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL, body TEXT NOT NULL
  )`,
  knowledge_resolution_versions: `CREATE TABLE knowledge_resolution_versions(
    slot TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL
  )`
}

function digest(value: unknown) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function verifyRuns(db: Database, parse: (input: unknown) => Run) {
  for (const row of db.prepare('SELECT owner,request,run,stop,receipt FROM runs').iterate()) {
    checkFormat(typeof row.receipt === 'string')
    const run = parse(JSON.parse(row.receipt))
    const { status, binding, stop, result, contract, runId } = run
    checkFormat(
      digest(row.owner) &&
        digest(run.digest) &&
        row.request === run.requestId &&
        row.run === runId &&
        row.stop === (stop?.requestId ?? null) &&
        (!binding || binding.fence >= run.chat.fence) &&
        (binding ||
          ![
            'running',
            'awaiting_confirmation',
            'cancel_requested',
            'cancelled',
            'completed',
            'invalid_result'
          ].includes(status)) &&
        (stop
          ? stop.revision < run.revision &&
            (status === 'cancel_requested' || status === 'cancelled')
          : status !== 'cancel_requested') &&
        (contract || (status !== 'invalid_result' && status !== 'expired')) &&
        !!result === (!!contract && status === 'completed') &&
        (!run.claimed || result)
    )
    if (result && contract) {
      const { properties, required } = contract.schema
      checkFormat(Object.keys(result).length === required.length)
      for (const field of required) {
        const type = properties[field].type
        checkFormat(
          Object.hasOwn(result, field) &&
            (type === 'integer'
              ? Number.isSafeInteger(result[field])
              : typeof result[field] === type)
        )
      }
    }
  }
}

function verifyEvents(db: Database) {
  for (const { rule, state } of db.prepare('SELECT rule,state FROM rule_state').iterate()) {
    checkFormat(digest(rule) && typeof state === 'string')
    const parsed = ruleState.parse(JSON.parse(state))
    checkFormat(parsed.seq > 0 && (parsed.since === undefined || parsed.since <= parsed.at))
  }
  const activations = db.prepare(`SELECT a.run,a.rule,a.target,o.request FROM activations a
    LEFT JOIN occurrences o ON o.run=a.run AND o.rule=a.rule AND o.reason='reserved'`)
  for (const { run, rule, target, request } of activations.iterate()) {
    checkFormat(typeof run === 'string' && run && digest(rule) && digest(target) && request)
  }
  const events = db.prepare(`SELECT o.*, s.rule AS known, a.run AS activation FROM occurrences o
    LEFT JOIN rule_state s ON s.rule=o.rule LEFT JOIN activations a ON a.run=o.run`)
  for (const { request, known, reason, run, activation, seq } of events.iterate()) {
    checkFormat(
      digest(request) &&
        known &&
        typeof seq === 'number' &&
        Number.isSafeInteger(seq) &&
        seq > 0 &&
        typeof reason === 'string'
    )
    checkFormat(
      run === null
        ? [
            'duplicate',
            'late',
            'gap',
            'rearmed',
            'restored',
            'latched',
            'holding',
            'denied',
            'suppressed'
          ].includes(reason)
        : activation && ['reserved', 'reconcile', 'skip', 'merge'].includes(reason)
    )
  }
}

export function initializeExecution(
  db: Database,
  parse: (input: unknown) => Run,
  maintenance = false
) {
  initializeFormat(db, {
    version: formats.execution,
    maintenance,
    application: 0x41494552, // Stable receipt application ID
    schema: { ...core, ...stages, ...resolutions },
    verify(db, present) {
      const order = Object.keys(core)
      if (!present.has('active_targets')) {
        // The original constructor could stop between statements, before accepting any writes.
        checkFormat(present.size < order.length)
        for (const name of order.slice(0, present.size)) {
          checkFormat(present.has(name) && !db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())
        }
        return
      }
      checkFormat(order.every((name) => present.has(name)))
      for (const group of [stages, resolutions]) {
        const names = Object.keys(group)
        checkFormat(names.every((name) => present.has(name) === present.has(names[0])))
      }
      verifyRuns(db, parse)
      verifyEvents(db)
      if (present.has('knowledge_resolutions')) {
        verifyResolutions(db)
      }
      if (present.has('knowledge_stages')) {
        verifyStages(db, present.has('knowledge_resolutions'))
      }
    }
  })
}
