import { worldSignals, type HealthSignal } from '../../../shared/loupist/curation-signals'
import type { WorldHit } from '../../../shared/loupist/world-query'
import { readBindingLinks, identityPolicy } from '../knowledge/identity-policy'
import { worldProcessor } from '../knowledge/desktop-processor'
import { projectWorld, worldIssuerBatch } from '../knowledge/world-binding-snapshot'
import { WorldBindingAdapter } from '../knowledge/world-binding-adapter'
import { activeHints } from '../asset-cache/identity-hints'
import { onWorldCommit } from '../lens-wiki/service'
import { requireThat } from '../contract'
import { desktopReader, lensHost, type Access } from '../workspace-access'
import { authorized } from '../world/publisher'
import { restricted } from '../../../shared/loupist/world-disclosure'
import { readWorldPage } from '../world/refresh'
import { configurationLifetime } from '../world/lifetime'
import { binding } from '../processing/binding'
import type { StorageClient } from '../storage/client'
import type { hygiene } from './hygiene'
import type { Maintenance } from './maintenance'
import { curationPrompt, topicFor } from './topic'
import { curationPolicy, approved } from './policy'

type Scan = ReturnType<typeof hygiene>
type Slice = { access: Access; cursor: number; turn: number }
function isScan(value: unknown): value is Scan {
  return (
    !!value &&
    typeof value === 'object' &&
    'issues' in value &&
    Array.isArray(value.issues) &&
    'candidates' in value &&
    Array.isArray(value.candidates) &&
    'next' in value &&
    Number.isSafeInteger(value.next) &&
    'pending' in value &&
    Number.isSafeInteger(value.pending)
  )
}
export async function maintain(
  slice: Slice,
  storage: StorageClient,
  signal: AbortSignal,
  current: () => boolean,
  notify: () => void
) {
  const access = { ...slice.access, current }
  const { scope, data } = access
  const check = () => requireThat(current(), 'denied')
  check()
  const send = (maintenance: Maintenance) =>
    storage.lens(
      { actor: 'user', scopeKey: data.lens, request: { action: 'lint' }, maintenance },
      current,
      signal
    )
  const priority = await storage.signals({ op: 'list', scope, manualOnly: true }, current, signal)
  const decisions = await identityPolicy(storage, scope, current, signal).read()
  const publicAliases = await activeHints(storage, data.watch, signal)
  const reviews = await readBindingLinks(storage, signal, decisions.identityReviews, publicAliases)
  check()
  const scan = await send({
    op: 'scan',
    cursor: slice.cursor,
    priority: priority.flatMap((s) => (s.pageId ? [s.pageId] : [])),
    reviews
  })
  requireThat(isScan(scan), 'invalid')
  const prevCursor = slice.cursor
  slice.cursor = scan.next
  const turn = slice.turn
  if (scan.next === 0) {
    slice.turn++
  }
  const { candidates, issues, fix } = scan
  const pages = candidates.map((c) => c.pageId)
  const subjects = candidates.filter((c) => c.ref)
  const prior = await storage.signals({ op: 'list', scope }, current, signal)
  const oldest =
    subjects.length && !scan.next && turn % (subjects.length + 1) === subjects.length
      ? prior.findLast((i) => !i.pageId && !!i.revisionId)
      : undefined
  const manual = priority.find((s) => !s.pageId && s.revisionId) ?? oldest
  const actionable = (c: (typeof subjects)[number]) =>
    !c.pending &&
    (!!c.duplicate ||
      issues.some(
        (i) =>
          i.pageId === c.pageId && ['forecast_due', 'relative_date', 'long_page'].includes(i.kind)
      ))
  const subject = manual
    ? undefined
    : (subjects.find((c) => priority.some((s) => s.pageId === c.pageId)) ??
      subjects.find(actionable) ??
      subjects[(turn + Math.floor(prevCursor / 5)) % Math.max(1, subjects.length)])
  const read = desktopReader(access, signal)
  let hits: WorldHit[] = []
  let worldReady = false
  let reviewed: HealthSignal | undefined
  try {
    const result = await read('world', async (ctx) => {
      let from = subject?.ref?.name
      if (manual) {
        const snapshot = await authorized(
          ctx,
          { scope: ctx.scope, purpose: 'editor', passive: true },
          ctx.signal
        )
        ctx.check()
        const row = snapshot.revisions.find((r) => r.revisionId === manual.revisionId)
        if (
          !row?.current ||
          !row.available ||
          row.audience !== 'public' ||
          restricted(snapshot.origins?.[row.revisionId])
        ) {
          reviewed = manual
          return
        }
        from = row.from
      }
      return readWorldPage(
        ctx,
        {
          desktop: false,
          chat: false,
          request: {
            mode: 'neighborhood',
            limit: 32,
            ...decisions,
            publicAliases,
            from,
            hops: 1
          }
        },
        true
      )
    })
    check()
    if (result) {
      worldReady = true
      reviewed = manual
      hits = result.hits
      if (subject?.ref) {
        const lookup = await worldIssuerBatch(storage, signal, hits, false, subject.ref)
        check()
        const adapter = new WorldBindingAdapter(
          projectWorld(hits, false, lookup).subjects,
          [],
          reviews,
          lookup
        )
        const match = adapter.resolveEntity(subject.ref)
        if (match.status !== 'bound') {
          if (!result.truncated || match.status === 'ambiguous') {
            issues.push({ kind: 'broken_binding', pageId: subject.pageId })
          }
          hits = []
        } else {
          hits = hits.filter((h) => h.fromId === match.localWorldId)
        }
      }
    }
  } catch (error) {
    if (!(
      error instanceof Error &&
      ['setup-required', 'missing', 'missing-binary', 'unavailable', 'entity_not_found'].includes(
        error.message
      )
    )) {
      throw error
    }
    if (subject && ['missing', 'entity_not_found'].includes(error.message)) {
      issues.push({ kind: 'broken_binding', pageId: subject.pageId })
    }
  }
  for (const item of worldSignals(hits)) {
    if (
      item.kind === 'distillation_lag' &&
      subject &&
      !hits.some((h) => !h.historical && Date.parse(h.recordedAt) > Date.parse(subject.updatedAt))
    ) {
      continue
    }
    issues.push({ ...item, pageId: subject?.pageId })
  }
  const drain = priority.filter((i) =>
    i.pageId
      ? pages.includes(i.pageId)
      : i === reviewed || hits.some((h) => h.revisionId === i.revisionId)
  )
  const refreshed = hits.map((h) => h.revisionId)
  if (reviewed?.revisionId) {
    refreshed.push(reviewed.revisionId)
  }
  const updated = await storage.signals(
    {
      op: 'refresh',
      scope,
      items: issues,
      pages,
      drain,
      checked: subject?.pageId,
      world: worldReady && !manual && !subject ? 'overview' : refreshed
    },
    current,
    signal
  )
  if (JSON.stringify(updated) !== JSON.stringify(prior)) {
    notify()
  }
  if (fix) {
    check()
    await send({ op: 'repair', change: fix })
    notify()
    return
  }
  if (
    worldReady &&
    pages.length &&
    (await onWorldCommit(lensHost(access, signal, 'user', current), pages))
  ) {
    notify()
  }
  if (!subject || subject.pending || scan.pending >= 5 || !worldReady) {
    return
  }
  const topic = topicFor(subject, hits, issues)
  if (!topic) {
    return
  }
  const policy = curationPolicy(storage, scope, current, signal)
  const grant = await policy.read()
  if (!grant.revision || !(await policy.canReserve(topic.pageId, Date.now()))) {
    return
  }
  const revision = grant.revision
  await read('world', async (ctx) => {
    const snapshot = await binding(ctx, configurationLifetime(ctx.scope.owner)).access()
    if (!approved(snapshot, revision)) {
      return
    }
    const packet = await send({ op: 'prepare', topic })
    requireThat(typeof packet === 'string', 'invalid')
    const confirm = async () => {
      check()
      requireThat(
        (await policy.read()).version === grant.version &&
          (await send({ op: 'prepare', topic })) === packet,
        'stale'
      )
      check()
    }
    await worldProcessor.curate(
      ctx,
      revision,
      curationPrompt(packet),
      async () => {
        await confirm()
        requireThat(await policy.reserve(grant.version, topic.pageId, Date.now()), 'stale')
        check()
      },
      async (answer, live) => {
        await confirm()
        live()
        if (await send({ op: 'stage', topic, answer, packet })) {
          notify()
        }
      }
    )
  })
}
