import { admitWork } from './updates/drain'
import { isAbsolute, resolve } from 'node:path'
import { getAppEnvironment, hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { knowledgeReceiptWorker, spawnReceiptWorker } from './receipt-client-worker'
import { captureActiveRpcCall } from '../runtime/rpc/callers/active-call'
import { WorkerThreadRequestQueue } from '../worker-threads/worker-thread-request-queue'
import type { WorkerThreadFactory } from '../worker-threads/worker-thread-transport'
import type { ReceiptReply, ReceiptRequest, OwnerRequest } from './receipt-operations'
import { createProfileKnowledge } from './knowledge-client'
import type {
  DispatchKnowledge,
  Permission,
  PolicyRequest,
  ProfileKnowledgeOptions
} from './knowledge-operations'
import { requireThat } from './contract'

export class ReceiptClient {
  private readonly policies = new Map<number, (permission: Permission) => boolean>()
  private calls = 0
  private readonly queue: WorkerThreadRequestQueue<OwnerRequest, ReceiptReply>
  private readonly lifetime = new AbortController()
  private closing?: Promise<void>

  constructor(
    directory: string,
    factory: WorkerThreadFactory = () => spawnReceiptWorker(directory)
  ) {
    this.queue = new WorkerThreadRequestQueue({
      factory,
      idleTeardownMs: 60_000,
      maxConsecutiveDeaths: 2,
      queueCap: { maxQueuedCalls: 258, describeFull: () => 'unavailable' },
      isProgress: (message) => {
        if (!isPolicyRequest(message)) {
          return false
        }
        const { id, permission, verdict } = message
        let allowed = false
        try {
          allowed = this.policies.get(id)?.(permission) === true
        } catch {
          // Missing or failed authority always denies the operation.
        }
        Atomics.store(verdict, 0, allowed ? 1 : -1)
        Atomics.notify(verdict, 0)
        return true
      },
      awaitRetirement: true,
      onUnavailable: () => {},
      createUnavailableError: () => new Error('unavailable'),
      describeTimeout: () => 'Receipt database timed out',
      describeExit: (code) => `Receipt worker exited (${code})`,
      describeCrashLoop: () => 'Receipt worker unavailable'
    })
  }

  check() {
    this.lifetime.signal.throwIfAborted()
  }

  async request(
    { beforeDispatch, ...input }: Omit<ReceiptRequest, 'id'> & { beforeDispatch?: () => void },
    signal?: AbortSignal
  ) {
    this.check()
    const active = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const withCaller = captureActiveRpcCall()
    // Once dispatched, a write may already have committed. Never retry it on a lost reply.
    const reply = await this.admit(() =>
      this.queue.dispatch(
        (id) => ({ ...input, id }),
        30_000,
        active,
        undefined,
        true,
        false,
        beforeDispatch && (() => withCaller(beforeDispatch))
      )
    )
    active.throwIfAborted()
    if (!('value' in reply)) {
      throw new Error('error' in reply ? reply.error : 'unavailable')
    }
    return reply.value
  }

  private async admit<T>(run: () => Promise<T>) {
    requireThat(this.calls < 257, 'unavailable')
    this.calls++
    try {
      return await admitWork(run)
    } finally {
      this.calls--
    }
  }

  private readonly dispatchKnowledge: DispatchKnowledge = async (
    ticket,
    knowledge,
    signal,
    check
  ) => {
    this.check()
    const withCaller = captureActiveRpcCall()
    const allowed = (permission: Permission) => withCaller(() => check(permission))
    let requestId: number | undefined
    const dispatch = () =>
      this.queue.dispatch(
        (id) => {
          requestId = id
          this.policies.set(id, allowed)
          return { id, ticket, knowledge }
        },
        30_000,
        signal,
        undefined,
        true,
        false,
        () => requireThat(allowed({ kind: 'read' }), 'denied')
      )
    try {
      const reply = await this.admit(dispatch)
      if (!('knowledge' in reply)) {
        throw new Error('error' in reply ? reply.error : 'unavailable')
      }
      return reply.knowledge
    } finally {
      if (requestId !== undefined) {
        this.policies.delete(requestId)
      }
    }
  }

  static registerKnowledge<Context>(directory: string, options: ProfileKnowledgeOptions<Context>) {
    checkAdmission()
    const { profileId, addonPath, addonSha256, desktopSetup } = options
    requireThat(
      !profiles.has(directory) &&
        isAbsolute(directory) &&
        resolve(directory) === directory &&
        profileId &&
        isAbsolute(addonPath) &&
        addonPath.endsWith('.node') &&
        /^[a-f0-9]{64}$/.test(addonSha256) &&
        typeof options.current === 'function' &&
        typeof options.invalidate === 'function',
      'unavailable'
    )
    const worker = knowledgeReceiptWorker(directory, {
      profileId,
      addonPath,
      addonSha256,
      desktopSetup: desktopSetup === true
    })
    const owner = new ReceiptClient(directory, worker.factory)
    const client = createProfileKnowledge(
      options,
      owner.lifetime.signal,
      owner.dispatchKnowledge,
      worker.lifetime
    )

    profiles.set(directory, owner)
    return { bind: client.bind }
  }

  close() {
    this.closing ??= this.drain()
    return this.closing
  }

  private async drain() {
    this.lifetime.abort(new Error('unavailable'))
    try {
      // Invalidation drops queued turns. Let the active transaction settle before closing its handle.
      await this.queue.dispatch(
        (id) => ({ id, close: true }),
        30_000,
        undefined,
        undefined,
        false,
        true
      )
    } catch {
      // An idle or failed worker may already have exited.
    } finally {
      this.queue.dispose()
      await this.queue.retired()
    }
  }
}

function isPolicyRequest(message: { id: number }): message is PolicyRequest {
  return 'permission' in message && 'verdict' in message && message.verdict instanceof Int32Array
}

export const registerProfileKnowledge = ReceiptClient.registerKnowledge
const profiles = new Map<string, ReceiptClient>()
let installed = false
let shuttingDown = false

function checkAdmission() {
  requireThat(!shuttingDown, 'unavailable')
  if (!installed && hasAppEnvironment()) {
    getAppEnvironment().onWillQuit(() => {
      void shutdownProfileReceipts().catch(() => {})
    })
    installed = true
  }
}

export async function shutdownProfileReceipts() {
  shuttingDown = true
  await Promise.all(Array.from(profiles.keys(), closeProfileReceipts))
}

export function profileReceipts(directory: string) {
  checkAdmission()
  let owner = profiles.get(directory)
  if (!owner) {
    owner = new ReceiptClient(directory)
    profiles.set(directory, owner)
  }
  return owner
}

export async function closeProfileReceipts(directory: string) {
  const owner = profiles.get(directory)
  if (owner) {
    await owner.close()
    if (profiles.get(directory) === owner) {
      profiles.delete(directory)
    }
  }
}
