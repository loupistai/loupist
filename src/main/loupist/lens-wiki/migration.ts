import { sourceHead, verifySource, withLensKnowledge } from '../upgrade/lens-knowledge'
import { z } from 'zod'
import { resolution } from '../knowledge-boundary'
import { citationSnapshot, lensPage, evolutionEntry } from '../../../shared/loupist/lens-page'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { lensCheck } from '../../../shared/loupist/lens-wiki'
import { reviewedQuantity } from './legacy-quantity'
import { key, requireThat } from '../contract'
import { legacyChange, replayLegacy, type LegacyChange } from './legacy-history'
import { digest } from './files'
import { lensAccess, protectedContentHash, sourceOwner, type LensAccess } from './access'
import { decode, type LensLibrary } from './store'
import type { LensSource } from './source'

function materialize(
  lib: LensLibrary,
  rows: string[],
  changes: LegacyChange[],
  records: ReturnType<typeof replayLegacy>,
  priorLength: number,
  priorHash: string
) {
  const redirects = new Map<string, string>()
  for (const [index, { edit, recordedAt, pin }] of changes.entries()) {
    if (index === priorLength) {
      requireThat(protectedContentHash(lib) === priorHash, 'legacy_history_changed')
    }
    const revision = edit.op === 'save' ? pin?.object.revision : edit.revisionId
    const record = revision && records.get(revision)
    requireThat(record && revision, 'invalid_legacy_lens')
    const computation = key('lens.computation', record.root)
    const id = `thesis/migrated-${computation}`
    redirects.set(revision, id)
    redirects.set(computation, id)

    const head = lib.pages.find((p) => p.id === id)
    requireThat(!head || head.updatedBy === 'legacy', 'conflict')
    const version = (head?.revision ?? 0) + 1
    let page
    const citationIds: string[] = []
    if (edit.op === 'save') {
      const { from, title, source, start, end, relation, to, lens } = edit
      const entity = { key: 'subject', name: from }
      const citation = `legacy-${revision}`
      citationIds.push(citation)
      lib.citations.push(
        citationSnapshot.parse({
          id: citation,
          pageIds: [id],
          title,
          sourceType: 'note',
          origin: 'legacy',
          capturedAt: recordedAt,
          quote: source
        })
      )
      const value = source.slice(start, end)
      const body = [
        `${from} · ${relation} · ${to}`,
        `> ${source.replaceAll('\n', '\n> ')} [^${citation}]`,
        `${lens.measurement} · ${value} ${lens.unit}`,
        JSON.stringify(lens)
      ].join('\n\n')
      page = lensPage.parse({
        id,
        kind: 'thesis',
        title,
        body,
        revision: version,
        entities: [entity],
        updatedBy: 'legacy',
        updatedAt: recordedAt,
        restricted: true,
        archived: !edit.available
      })
      for (const [role, condition] of [
        ['support', lens.support],
        ['counter', lens.counter]
      ] as const) {
        if (!condition) {
          continue
        }
        const check = lensCheck.safeParse({
          id: `${role}-${revision}`,
          pageId: id,
          label: `${lens.measurement} ${condition}`,
          createdAt: recordedAt,
          createdBy: 'user',
          enabled: false,
          target: {
            kind: 'metric',
            entity,
            dimension: {
              metric: lens.measurement,
              unit: lens.unit,
              periodSelector: { mode: 'exact', period: 'legacy' }
            }
          },
          triggerWhen: { op: condition[0], decimal: condition.slice(1) },
          lastSnapshot: {
            values: [value],
            period: 'legacy',
            state: 'unbound',
            observedAt: recordedAt
          }
        })
        if (check.success && reviewedQuantity(source, start, end, lens.unit)) {
          lib.checks.push(check.data)
        }
      }
    } else {
      requireThat(head, 'invalid_legacy_lens')
      page = { ...head, archived: true, revision: version, updatedAt: recordedAt }
    }
    lib.pages = lib.pages.filter((p) => p.id !== id)
    lib.pages.push(page)
    lib.revisions.push(page)
    lib.evolution.push(
      evolutionEntry.parse({
        id: `migration-${digest(rows[index])}`,
        pageId: id,
        revision: version,
        author: 'legacy',
        summary: edit.op === 'save' ? edit.title : 'Withdrawn',
        recordedAt,
        citationIds
      })
    )
  }
  if (changes.length === priorLength) {
    requireThat(protectedContentHash(lib) === priorHash, 'legacy_history_changed')
  }
  return [...redirects]
}

function merge(original: LensLibrary, imported: LensLibrary): LensLibrary {
  const kept = <T extends { id: string }>(existing: T[], adding: T[]) => {
    const ids = new Set(existing.map((r) => r.id))
    requireThat(!adding.some((r) => ids.has(r.id)), 'conflict')
    return [...existing, ...adding]
  }
  return {
    ...original,
    pages: kept(
      original.pages.filter((p) => !isReservedLensId(p.id)),
      imported.pages
    ),
    revisions: [
      ...original.revisions.filter((p) => !isReservedLensId(p.id)),
      ...imported.revisions
    ],
    checks: kept(
      original.checks.filter((c) => !isReservedLensId(c.pageId)),
      imported.checks
    ),
    citations: kept(
      original.citations.filter((c) => !c.pageIds.some(isReservedLensId)),
      imported.citations
    ),
    evolution: kept(
      original.evolution.filter((e) => !isReservedLensId(e.pageId)),
      imported.evolution
    )
  }
}

export function projectLensHistory(
  path: string,
  source: LensSource,
  original: LensLibrary,
  prior: string
) {
  return withLensKnowledge(path, (db) => {
    const { scope, viewer, destination } = source
    const head = sourceHead(db, source)
    const config = resolution.shape.document.parse(JSON.parse(head.document))
    requireThat(config.settings !== 'off' && !config.pins.length, 'denied')
    const rows: string[] = []
    const changes: LegacyChange[] = []
    const proofs: Extract<LensAccess, { state: 'ready' }>['proofs'] = []
    for (const row of db
      .prepare('SELECT seq,body,checksum FROM world_revision WHERE destination=? ORDER BY seq')
      .iterate(destination)) {
      requireThat(
        row.seq === rows.length + 1 &&
          typeof row.body === 'string' &&
          typeof row.checksum === 'string' &&
          digest(row.body) === row.checksum,
        'invalid_legacy_lens'
      )
      const change = legacyChange.parse(JSON.parse(row.body))
      if (change.edit.op === 'save') {
        const p = change.pin
        requireThat(
          p &&
            p.grantEpoch === '1' &&
            p.binding ===
              digest(
                JSON.stringify([
                  'aie.knowledge.v1',
                  'binding',
                  [scope, p.routeId, 1, p.object.sourceId]
                ])
              ),
          'denied'
        )
        proofs.push({
          checksum: row.checksum,
          pin: {
            route: p.routeId,
            source: p.object.sourceId,
            digest: p.digest,
            object: JSON.stringify([
              z.object({ hostId: z.string().min(1) }).parse(JSON.parse(scope)).hostId,
              p.object
            ])
          }
        })
      } else {
        proofs.push({ checksum: row.checksum })
      }
      rows.push(row.body)
      changes.push(change)
    }
    requireThat(rows.length === head.seq, 'invalid_legacy_lens')
    const priorLength = prior && prior !== '\n' ? prior.split('\n').length - 1 : 0
    requireThat(
      !prior ||
        prior === '\n' ||
        (prior.endsWith('\n') && prior === `${rows.slice(0, priorLength).join('\n')}\n`),
      'legacy_history_changed'
    )
    const records = replayLegacy(destination, viewer, changes)
    const imported = decode(new Map())
    const aliases = materialize(
      imported,
      rows,
      changes,
      records,
      priorLength,
      protectedContentHash(original)
    )
    const lib = merge(original, imported)
    const access = lensAccess.parse({
      state: 'ready',
      owner: sourceOwner(source),
      epoch: head.epoch,
      configRevision: head.configRevision,
      configHash: head.configHash,
      contentHash: protectedContentHash(lib),
      proofs,
      aliases
    })
    requireThat(access.state === 'ready', 'denied')
    verifySource(db, source, access)
    return { lib, access }
  })
}
