import { closeJournalConnection } from './world/storage'
import { profileFolder } from './profile-folders'
import { pinKnowledgeFile } from './knowledge-files'
import { chmod, lstat, mkdir, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { hardenWindowsCredentialPath } from '../../shared/secure-storage/windows-credential-file-io'
import { installWorkerSendLedger } from '../worker-threads/worker-send-ledger'
import { applyReceiptRequest, Receipts } from './receipts'
import { openAfterCreation } from './sqlite-format'
import type { OwnerRequest, ReceiptReply } from './receipt-operations'
import { requireThat } from './contract'
import { KnowledgeFailure } from './knowledge-boundary'
import { createKnowledgeWorker } from './knowledge-worker'
import type { Provision } from './knowledge-operations'

installWorkerSendLedger('loupist-receipts')

async function openExecutionReceipts(directory: string) {
  const base = profileFolder(directory, 'loupist')
  await mkdir(base, { recursive: true, mode: 0o700 })
  const folder = await lstat(base)
  requireThat(folder.isDirectory(), 'unavailable')
  if (process.platform === 'win32') {
    requireThat(await hardenWindowsCredentialPath(base, true), 'unavailable')
  } else if ((folder.mode & 0o7777) !== 0o700) {
    await chmod(base, 0o700)
  }
  const path = join(base, 'execution-v1.sqlite')
  try {
    const file = await open(path, 'wx', 0o600)
    await file.close()
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error
    }
  }
  const file = await lstat(path)
  requireThat(file.isFile() && file.nlink === 1, 'unavailable')
  if (process.platform === 'win32') {
    requireThat(await hardenWindowsCredentialPath(path, false), 'unavailable')
  } else if ((file.mode & 0o7777) !== 0o600) {
    await chmod(path, 0o600)
  }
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

async function knowledgePath(directory: string) {
  const path = join(directory, 'loupist', 'knowledge-v1.sqlite')
  const file = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new KnowledgeFailure('setup-required')
    }
    throw error
  })
  requireThat(
    file.isFile() && file.nlink === 1 && file.size > 0 && (await realpath(path)) === path,
    'unavailable'
  )
  return path
}

function safeFailure(error: unknown) {
  if (
    error instanceof KnowledgeFailure ||
    (error instanceof Error && ['denied', 'conflict', 'stale'].includes(error.message))
  ) {
    return error.message
  }
  return 'unavailable'
}

const port = parentPort
if (port) {
  const { directory, knowledge }: { directory: string; knowledge?: Provision } = workerData
  let owner: ReturnType<typeof openExecutionReceipts> | undefined
  let binding: ReturnType<typeof createKnowledgeWorker> | undefined
  let closing: Promise<void> | undefined
  let pending: Promise<unknown> | undefined

  async function retire() {
    try {
      await binding?.close()
      await pending?.catch(() => {})
    } finally {
      const store = await owner
      try {
        store?.receipts.close()
        await closeJournalConnection()
      } finally {
        store?.lease.close()
      }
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
        requireThat(!closing && !pending, 'unavailable')
        owner ??= openExecutionReceipts(directory).catch((error) => {
          owner = undefined
          throw error
        })
        const { receipts: store, lease } = await owner
        lease.check()
        requireThat(!closing, 'unavailable')
        if ('knowledge' in request) {
          requireThat(knowledge, 'unavailable')
          binding ??= createKnowledgeWorker(
            directory,
            knowledge,
            () => knowledgePath(directory),
            (message) => port.postMessage(message)
          )
          const turn = binding.run(request)
          pending = turn
          try {
            reply = { id, knowledge: await turn }
          } finally {
            pending = undefined
          }
        } else {
          reply = { id, value: applyReceiptRequest(store, request) }
        }
        lease.check()
      }
    } catch (error) {
      reply = {
        id,
        error:
          'knowledge' in request
            ? safeFailure(error)
            : error instanceof Error
              ? error.message
              : 'unavailable'
      }
    }
    port.postMessage(reply)
  })
  port.once('close', () => {
    closing ??= retire()
    void closing.catch(() => {})
  })
}
