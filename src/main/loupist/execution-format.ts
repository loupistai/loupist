import formats from '../../shared/loupist/upgrade/formats.json'
import type Database from '../sqlite/sync-database'
import type { Run } from './receipts'
import { checkFormat, initializeFormat } from './sqlite-format'

export const executionId = 0x41494552
export const executionSchema = {
  runs: `CREATE TABLE runs(
    owner TEXT NOT NULL, request TEXT NOT NULL, run TEXT NOT NULL,
    stop TEXT, receipt TEXT NOT NULL,
    PRIMARY KEY(owner,request), UNIQUE(owner,run), UNIQUE(owner,stop)
  )`
}

function digest(value: unknown) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export function verifyRuns(db: Database, parse: (input: unknown) => Run) {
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

export function initializeExecution(db: Database, parse: (input: unknown) => Run) {
  initializeFormat(db, {
    version: formats.execution,
    application: executionId,
    schema: executionSchema,
    verify(db, present) {
      if (present.has('runs')) {
        verifyRuns(db, parse)
      }
    }
  })
}
