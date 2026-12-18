import { knowledgeRecovery } from '../knowledge-recovery'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import { parentPort, workerData } from 'node:worker_threads'
import type { Request, Reply } from './protocol'
import { connect } from './database'

installWorkerSendLedger('loupist-storage')
const port = parentPort
let db: Awaited<ReturnType<typeof connect>> | undefined
let pending = Promise.resolve()
port?.on('message', (request: Request) => {
  pending = pending.then(async () => {
    let reply: Reply = { id: request.id }
    try {
      if (request.op === 'close') {
        db?.close()
        db = undefined
      } else {
        const authorize = () => {
          if (request.cancelled && Atomics.load(request.cancelled, 0)) {
            throw new Error('denied')
          }
          const verdict = new Int32Array(new SharedArrayBuffer(4))
          port.postMessage({ id: request.id, verdict })
          Atomics.wait(verdict, 0, 0, 2000)
          if (Atomics.load(verdict, 0) !== 1) {
            throw new Error('denied')
          }
        }
        if (request.op === 'lens') {
          const { runLens } = await import('../lens-wiki/worker')
          reply.lens = runLens(workerData.directory, request.work, authorize)
        } else {
          db ??= await connect(workerData.directory)
          reply = db.run(request, authorize)
        }
      }
    } catch (error) {
      reply.error =
        error instanceof Error &&
        (knowledgeRecovery.has(error.message) ||
          error.message.startsWith('Invalid study: ') ||
          [
            'Script changed',
            'Script preview changed',
            'Unknown script',
            'Invalid script version',
            'Script limit reached',
            'Script chart limit reached',
            'User script is protected',
            'Chart layout changed',
            'Templates changed',
            'Template already exists',
            'Unknown template',
            'Unknown study',
            'Invalid chart layout',
            'Invalid pane',
            'Template limit reached',
            'Study limit reached',
            'User study is protected',
            'User template is protected',
            'Multiple studies match. Use study remove with an ID.',
            'Select a shorter range',
            'Indicator values were not saved',
            'conflict',
            'invalid_lens_request',
            'invalid_lens_bundle',
            'private_lens_content',
            'lens_revision_conflict',
            'legacy_history_changed',
            'exact_period_required',
            'missing',
            'invalid',
            'invalid_range',
            'section_not_unique',
            'user_owned_section_protected',
            'wiki_is_not_primary_evidence',
            'insufficient_independent_evidence',
            'invalid_citation',
            'missing_citation',
            'lens_file_changed',
            'unknown_proposal',
            'unknown_position',
            'holdings_changed',
            'sequence_conflict',
            'request_conflict',
            'stale',
            'too_many_pending',
            'too_many_positions',
            'frame_too_large',
            'no_history',
            'book_limit',
            'book_exists',
            'unknown_book',
            'denied',
            'Unknown citation revision',
            'Chart changed. Select the bars again.',
            'Chart changed before import',
            'Chart changed before deletion',
            'Unknown chart',
            'This chart contains user edits. Delete it from Charts in Loupist.',
            'Load a new snapshot before streaming to a deleted chart',
            'Switch the chart to Live before streaming',
            'Stream resolution changed',
            'Invalid study signal',
            'Drawing limit reached',
            'Reserved source',
            'Bars must be aligned and strictly ascending',
            'Load a provider series before streaming',
            'Load a fresh snapshot before switching feeds',
            'Conflicting sequence',
            'Late trade requires a correction',
            'Cannot mix ticks with a bar image',
            'Invalid volume',
            'Unknown bar or stale revision',
            'Unaligned bar',
            'Cannot mix bars with ticks',
            'Use correct for historical bars',
            'Unsupported timeframe',
            'Invalid range'
          ].includes(error.message))
          ? error.message
          : 'Storage unavailable'
    }
    port.postMessage(reply)
  })
})
port?.once('close', () => {
  void pending.then(() => db?.close())
})
