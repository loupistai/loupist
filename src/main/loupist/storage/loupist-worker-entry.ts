import { setSecurePathHardeningReporter } from '../../../shared/secure-storage/secure-path-hardening-report'
import { atStorageStage } from './stage'
import { storageFailure } from './failure'
import { closeStorage } from './close-storage'
import type { signalQueue } from '../curation/queue'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { installWorkerSendLedger } from '../../worker-threads/worker-send-ledger'
import { parentPort, workerData } from 'node:worker_threads'
import type { Request, Reply } from './protocol'
import { profileConnection, closeProfileConnection } from './database'
import { KnowledgeFailure } from '../knowledge-boundary'
import type { assetDatabase } from '../asset-cache/database'
import type { createKnowledgeWorker } from '../knowledge-worker'

installWorkerSendLedger('loupist-storage')
setSecurePathHardeningReporter(({ stage }) => {
  if (stage !== 'recovered') {
    console.warn('[Loupist] Storage protection failed', {
      stage: stage === 'addon' ? 'windows_security_addon' : 'acl'
    })
  }
})
const port = parentPort
let closeLens: (() => void) | undefined
let signals: ReturnType<typeof signalQueue> | undefined
let assets: ReturnType<typeof assetDatabase> | undefined
let knowledge: ReturnType<typeof createKnowledgeWorker> | undefined
function close() {
  const resources = { knowledge, signals, assets, closeLens, closeProfile: closeProfileConnection }
  knowledge = undefined
  signals = undefined
  assets = undefined
  closeLens = undefined
  return closeStorage(resources)
}
let pending = Promise.resolve()
port?.on('message', (request: Request) => {
  pending = pending.then(async () => {
    let reply: Reply = { id: request.id }
    try {
      if (request.op === 'close') {
        await close()
      } else if (request.op === 'releaseKnowledge') {
        knowledge?.close()
        knowledge = undefined
      } else {
        const authorize = () => {
          if (request.cancelled && Atomics.load(request.cancelled, 0)) {
            throw new LoupistDomainError('denied')
          }
        }
        authorize()
        if (request.op === 'curation') {
          signals ??= (await import('../curation/queue')).signalQueue(workerData.directory)
          reply.signals = await signals.run(request.input, authorize)
        } else if (request.op === 'assets') {
          const { assetDatabase } = await import('../asset-cache/database')
          assets ??= assetDatabase(workerData.directory)
          reply.assets = await assets.run(request.input, request.cancelled)
        } else if (request.op === 'knowledge' || request.op === 'verifyLens') {
          if (!request.cancelled) {
            throw new KnowledgeFailure('denied')
          }
          const { createKnowledgeWorker } = await import('../knowledge-worker')
          knowledge ??= createKnowledgeWorker(workerData.directory, request.provision)
          if (request.op === 'verifyLens') {
            reply.approved = await knowledge.verifyLens(request.proof, request.cancelled)
          } else {
            reply.knowledge = await knowledge.run({ ...request.turn, revoked: request.cancelled })
          }
        } else if (request.op === 'chartSignalsWarm') {
          await import('../chart-signals')
        } else if (request.op === 'chartSignals') {
          const { computeSignals } = await import('../chart-signals')
          authorize()
          reply.computed = computeSignals(request.scope, request.snapshot)
        } else if (request.op === 'lens') {
          const { runLens } = await import('../lens-wiki/worker')
          if (
            !['status', 'activeRules', 'hasContent', 'hasEnabledChecks'].includes(
              request.work.request.action
            )
          ) {
            const { prepareIssuers } = await import('../asset-cache/issuers')
            await prepareIssuers()
          }
          closeLens ??= (await import('../lens-wiki/store')).closeLens
          try {
            reply.lens = runLens(workerData.directory, request.work, authorize, request.approval)
          } catch (error) {
            const { LensChallenge } = await import('../lens-wiki/access')
            if (!(error instanceof LensChallenge)) {
              throw error
            }
            reply.challenge = { hash: error.hash, proof: error.proof }
          }
        } else {
          const db = await profileConnection(
            workerData.directory,
            request.op === 'chart' || request.op === 'watchCharts'
          )
          try {
            reply = db.run(request, authorize)
          } catch (error) {
            atStorageStage(error, 'sqlite_query')
          }
        }
      }
    } catch (error) {
      reply.error = storageFailure(request.op, error)
      if (reply.error.stage) {
        console.error('[Loupist] Storage operation failed', { stage: reply.error.stage })
      }
    }
    port.postMessage(reply)
  })
})
port?.once('close', () => {
  void pending.then(close).catch(() => console.error('[Loupist] Storage retirement failed'))
})
