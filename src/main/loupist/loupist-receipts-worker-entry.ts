import { ensureProfileFolder } from './profile-folders'
import { pinKnowledgeFile } from './knowledge-files'
import { ensureDatabaseFile } from './storage/secure-sqlite-files'
import { join } from 'node:path'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { installWorkerSendLedger } from '../worker-threads/worker-send-ledger'
import { applyReceiptRequest, Receipts } from './receipts'
import { openAfterCreation } from './sqlite-format'
import type { OwnerRequest, ReceiptReply } from './receipt-operations'
import { requireThat } from './contract'

installWorkerSendLedger('loupist-receipts')

async function openExecutionReceipts(directory: string) {
  const base = await ensureProfileFolder(directory)
  const path = join(base, 'execution-v1.sqlite')
  await ensureDatabaseFile(path)
  requireThat(!isMainThread, 'worker_required')
  const lease = pinKnowledgeFile(path)
  try {
    const receipts = await openAfterCreation(path, () => new Receipts(path))
    lease.check()
    return { receipts, lease }
  } catch (error) {
    lease.close()
    throw error
  }
}

const port = parentPort
if (port) {
  const { directory }: { directory: string } = workerData
  let owner: ReturnType<typeof openExecutionReceipts> | undefined
  let closing: Promise<void> | undefined
  async function retire() {
    const store = await owner
    try {
      store?.receipts.close()
    } finally {
      store?.lease.close()
    }
  }

  port.on('message', async (request: OwnerRequest) => {
    const { id } = request
    let reply: ReceiptReply
    try {
      if ('close' in request) {
        closing ??= retire()
        await closing
        reply = { id, closed: true }
      } else {
        requireThat(!closing, 'unavailable')
        owner ??= openExecutionReceipts(directory).catch((error) => {
          owner = undefined
          throw error
        })
        const { receipts: store, lease } = await owner
        lease.check()
        requireThat(!closing, 'unavailable')
        reply = { id, value: applyReceiptRequest(store, request) }
        lease.check()
      }
    } catch (error) {
      reply = {
        id,
        error: error instanceof Error ? error.message : 'unavailable'
      }
    }
    port.postMessage(reply)
  })
  port.once('close', () => {
    closing ??= retire()
    void closing.catch(() => {})
  })
}
