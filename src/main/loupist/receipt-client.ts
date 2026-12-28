import { admitWork } from './write-barrier'
import { isAbsolute, resolve } from 'node:path'
import { spawnReceiptWorker } from './receipt-client-worker'
import { captureActiveRpcCall } from '../runtime/rpc/callers/active-call'
import { WorkerThreadRequestQueue } from '../worker-threads/worker-thread-request-queue'
import type { WorkerThreadFactory } from '../worker-threads/worker-thread-transport'
import type { ReceiptReply, ReceiptRequest, OwnerRequest } from './receipt-operations'
import { createProfileKnowledge } from './knowledge-client'
import type { ProfileKnowledgeOptions } from './knowledge-operations'
import { awaitRetirements, profileStorage, releaseKnowledge } from './storage/client'
import { requireThat } from './contract'

export class ReceiptClient {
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
      idleTeardownMs: 600_000,
      maxConsecutiveDeaths: 2,
      queueCap: { maxQueuedCalls: 1024, describeFull: () => 'unavailable' },
      awaitRetirement: true,
      strictRetirement: true,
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
        60_000,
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
    requireThat(this.calls < 1023, 'unavailable')
    this.calls++
    try {
      return await admitWork(run)
    } finally {
      this.calls--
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
    const provision = { profileId, addonPath, addonSha256, desktopSetup: desktopSetup === true }
    const owner = new ReceiptClient(directory)
    const dispatch = profileStorage(directory).registerKnowledge(
      directory,
      provision,
      owner.lifetime.signal
    )
    const client = createProfileKnowledge(options, owner.lifetime.signal, dispatch)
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
        60_000,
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

export const registerProfileKnowledge = ReceiptClient.registerKnowledge
const profiles = new Map<string, ReceiptClient>()
let shuttingDown = false

function checkAdmission() {
  requireThat(!shuttingDown, 'unavailable')
}

export async function shutdownProfileReceipts() {
  shuttingDown = true
  await awaitRetirements(Array.from(profiles.keys(), closeProfileReceipts))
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
    await awaitRetirements([owner.close(), releaseKnowledge(directory)])
    if (profiles.get(directory) === owner) {
      profiles.delete(directory)
    }
  }
}
