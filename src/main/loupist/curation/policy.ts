import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { signalSchema } from '../../../shared/loupist/curation-signals'
import { readSessionKnowledgePolicy } from '../context/chat-knowledge-settings'
import type { StorageClient } from '../storage/client'
import type { ProcessingSnapshot } from '../processing/settings'
import type { desktopReader } from '../workspace-access'
import { configurationLifetime } from '../world/lifetime'
import { binding } from '../processing/binding'
import { key, requireThat } from '../contract'
import { parseInput } from '../../../shared/loupist/input-issue'

const budget = lazyZodSchema(() =>
  z.strictObject({ day: z.iso.date(), pages: z.array(z.string()).max(3) })
)
const consent = lazyZodSchema(() => z.strictObject({ revision: z.string().nullable() }))
const setting = lazyZodSchema(() => z.strictObject({ enabled: z.boolean(), stamp: z.string() }))
export function approved(snapshot: ProcessingSnapshot, revision: string | null) {
  return (
    snapshot.mode === 'model' &&
    snapshot.backgroundGrant &&
    !!snapshot.preference &&
    snapshot.revision === revision
  )
}
export function curationPolicy(
  storage: StorageClient,
  scope: string,
  current: () => boolean,
  signal: AbortSignal
) {
  const row = { family: 'research' as const, scope: key('lens.curation.consent.v1', scope) }
  async function read() {
    const { version, body } = await storage.read(row, current, signal)
    return { version, revision: body ? consent.parse(JSON.parse(body.toString())).revision : null }
  }
  async function allocation(page: string, now: number) {
    const record = { family: 'research' as const, scope: key('lens.curation.daily.v1') }
    const day = new Date(now).toISOString().slice(0, 10)
    const saved = await storage.read(record, current, signal)
    const last = saved.body ? budget.parse(JSON.parse(saved.body.toString())) : undefined
    if (last && last.day > day) {
      return
    }
    const pages = last?.day === day ? last.pages : []
    const id = key(scope, page)
    if (pages.length >= 3 || pages.includes(id)) {
      return
    }

    return { record, saved, day, pages, id }
  }
  return {
    read,
    async canReserve(page: string, now: number) {
      return !!(await allocation(page, now))
    },
    async configure(version: number, revision: string | null) {
      await storage.write(row, version, Buffer.from(JSON.stringify({ revision })), current, {
        signal
      })
    },
    async reserve(version: number, page: string, now: number) {
      const slot = await allocation(page, now)
      if (!slot) {
        return false
      }
      const { record, saved, day, pages, id } = slot
      await storage.write(
        record,
        saved.version,
        Buffer.from(JSON.stringify({ day, pages: [...pages, id] })),
        current,
        { signal, guard: { ...row, version } }
      )
      return true
    }
  }
}
export async function control(
  verb: string,
  input: string | undefined,
  workspace: string,
  session: string | undefined,
  scope: string,
  storage: StorageClient,
  current: () => boolean,
  signal: AbortSignal,
  reader: ReturnType<typeof desktopReader>
) {
  const enabled = (await readSessionKnowledgePolicy(workspace, session, false)).enabled
  if (verb === 'signal.list' || verb === 'signal.add') {
    requireThat(enabled, 'disabled')
    if (verb === 'signal.add') {
      const item = parseInput(() => signalSchema.parse(JSON.parse(input ?? '')))
      await storage.signals({ scope, op: 'add', item }, current, signal)
      return { status: 'queued', item }
    }
    return storage.signals({ scope, op: 'list' }, current, signal)
  }
  if (!enabled) {
    return { available: false, enabled: false, pages: [], stamp: '' }
  }
  const policy = curationPolicy(storage, scope, current, signal)
  const state = await policy.read()
  const snapshot = await reader('world', (ctx) =>
    binding(ctx, configurationLifetime(ctx.scope.owner)).access()
  ).catch((err: unknown) => {
    if (
      err instanceof Error &&
      ['setup-required', 'missing-binary', 'unavailable'].includes(err.message)
    ) {
      return undefined
    }
    throw err
  })
  const stamp = key('curation.settings', state.version, snapshot?.revision)
  const available = !!snapshot && approved(snapshot, snapshot.revision)
  if (verb === 'curation.configure') {
    const next = parseInput(() => setting.parse(JSON.parse(input ?? '')))
    requireThat(stamp === next.stamp && (!next.enabled || (available && snapshot)), 'stale')
    await policy.configure(state.version, next.enabled && snapshot ? snapshot.revision : null)
    return { status: 'saved' }
  }
  const items = await storage.signals({ op: 'list', scope }, current, signal)
  return {
    available,
    enabled: !!snapshot && approved(snapshot, state.revision),
    stamp,
    pages: [...new Set(items.flatMap((i) => (i.pageId ? [i.pageId] : [])))]
  }
}
