import { admitWork } from './updates/drain'
import { shutdownProfileReceipts } from './receipt-client'

const lifetime = new AbortController()
export const desktopKnowledgeSignal = lifetime.signal
const pending = new Map<string, Set<Promise<unknown>>>()

export async function runDesktopKnowledge<T>(owner: string, start: () => Promise<T>) {
  desktopKnowledgeSignal.throwIfAborted()
  const turns = pending.get(owner) ?? new Set<Promise<unknown>>()
  if (turns.size >= 32) {
    throw new Error('unavailable')
  }
  const work = admitWork(() => Promise.resolve().then(start))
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
  await Promise.all([assets?.(), shutdownProfileReceipts(), ...work])
  assets = undefined
}
export function shutdownLoupist() {
  return (closing ??= retire())
}
