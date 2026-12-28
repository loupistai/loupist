import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import { admitOperation } from './write-barrier'
import { shutdownStorage } from './storage/client'
import { shutdownProfileReceipts } from './receipt-client'

const lifetime = new AbortController()
export const desktopKnowledgeSignal = lifetime.signal
const pending = new Map<string, Set<Promise<unknown>>>()

export async function runDesktopKnowledge<T>(owner: string, start: () => Promise<T>) {
  desktopKnowledgeSignal.throwIfAborted()
  const turns = pending.get(owner) ?? new Set<Promise<unknown>>()
  const work = admitOperation(() => Promise.resolve().then(start))
  turns.add(work)
  pending.set(owner, turns)
  try {
    const result = await work
    desktopKnowledgeSignal.throwIfAborted()
    return result
  } finally {
    turns.delete(work)
    if (turns.size === 0) {
      pending.delete(owner)
    }
  }
}

let assets: (() => Promise<void>) | undefined
let closing: Promise<void> | undefined

export function ownDesktopAssets(close: () => Promise<void>) {
  if (assets || closing) {
    throw new Error('Asset lifetime unavailable')
  }
  assets = close
}
async function retire() {
  lifetime.abort()
  const work = Array.from(pending.values(), (turns) => Promise.allSettled(turns))
  const results = await Promise.allSettled([assets?.(), shutdownProfileReceipts(), ...work])
  await shutdownStorage()
  const failure = results.find((r) => r.status === 'rejected')
  if (failure) {
    throw failure.reason
  }
  assets = undefined
}
export function shutdownLoupist() {
  return (closing ??= retire())
}

lifecycle.register({ quiesce: shutdownLoupist })
