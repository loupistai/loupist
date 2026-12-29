import type { Translate } from '@/i18n/use-translate'
import type {
  WorldEdge,
  WorldHit,
  WorldNode,
  WorldPage
} from '../../../../../shared/loupist/world-query'
import type { Asset } from '../investment-state'
import {
  classifyOriginTaint,
  highestAuthorityRank,
  resolveChartSymbolForNode,
  sanitizeWorldLabel,
  type AuthorityRank,
  type OriginTaintFlags
} from './world-authority'
import type { WorldSelection } from './world-explorer-state'
import {
  buildContestedGroups,
  sortWitnesses,
  type ContestedWitnessGroup
} from './world-inspector-evidence'

export type { ContestedWitnessGroup }

export type WorldPeerCandidate = {
  id: string
  label: string
}

export type WorldInspectorModel = {
  kind: 'entity' | 'supernode' | 'relation' | 'meta'
  id: string
  title: string
  subtitle: string
  allCited?: boolean
  authorityRanks: readonly AuthorityRank[]
  highestRank: AuthorityRank
  taint: OriginTaintFlags
  contestedCount: number
  evidenceCount: number
  communityId: string | null
  memberCount?: number
  topLabels?: readonly string[]
  contestedGroups: ContestedWitnessGroup[]
  contestedStatements: WorldHit[]
  evidenceHits: WorldHit[]
  observations: WorldHit[]
  chartSymbol: string | null
  peers: WorldPeerCandidate[]
}

function mergeDedupedHits(primary: readonly WorldHit[], extra: readonly WorldHit[]): WorldHit[] {
  const byRevision = new Map<string, WorldHit>()
  for (const hit of extra) {
    byRevision.set(hit.revisionId, hit)
  }
  for (const hit of primary) {
    byRevision.set(hit.revisionId, hit)
  }
  return [...byRevision.values()]
}

function hitMatchesNode(
  hit: WorldHit,
  node: WorldNode,
  labelById: ReadonlyMap<string, string>
): boolean {
  if (node.kind === 'entity') {
    return hit.fromId === node.id || hit.toId === node.id
  }
  if (node.citations.some((citation) => citation.revisionId === hit.revisionId)) {
    return true
  }
  const topSet = new Set(node.topLabels.map((item) => item.toLowerCase()))
  const fromLabel = labelById.get(hit.fromId)?.toLowerCase() ?? hit.from.toLowerCase()
  const toLabel =
    (hit.toId ? labelById.get(hit.toId) : undefined)?.toLowerCase() ?? hit.to.toLowerCase()
  return topSet.has(fromLabel) || topSet.has(toLabel)
}

function hitMatchesEdge(hit: WorldHit, edge: WorldEdge): boolean {
  if (edge.kind === 'relation') {
    return hit.revisionId === edge.id && hit.fromId === edge.from && hit.toId === edge.to
  }
  return edge.citations.some((citation) => citation.revisionId === hit.revisionId)
}

function collectPeerCandidates(
  targetNode: WorldNode | undefined,
  page: WorldPage,
  displayLabels: ReadonlyMap<string, string>,
  allHits: readonly WorldHit[]
): WorldPeerCandidate[] {
  const entities = page.nodes.filter((node) => node.kind === 'entity')
  const observedEntityIds = new Set(
    allHits.filter((hit) => hit.observation).map((hit) => hit.fromId)
  )
  if (!targetNode || targetNode.kind !== 'entity') {
    return [...entities]
      .sort(
        (a, b) =>
          (observedEntityIds.has(a.id) ? 0 : 1) - (observedEntityIds.has(b.id) ? 0 : 1) ||
          b.evidenceCount - a.evidenceCount ||
          a.label.localeCompare(b.label)
      )
      .slice(0, 8)
      .map((node) => ({ id: node.id, label: displayLabels.get(node.id) ?? node.label }))
  }
  const connected = new Set<string>()
  for (const edge of page.edges) {
    if (edge.from === targetNode.id) {
      connected.add(edge.to)
    }
    if (edge.to === targetNode.id) {
      connected.add(edge.from)
    }
  }
  const ordered = entities
    .filter((node) => node.id !== targetNode.id)
    .sort((a, b) => {
      const aObs = observedEntityIds.has(a.id) ? 0 : 1
      const bObs = observedEntityIds.has(b.id) ? 0 : 1
      if (aObs !== bObs) {
        return aObs - bObs
      }
      const aConn = connected.has(a.id) ? 0 : 1
      const bConn = connected.has(b.id) ? 0 : 1
      if (aConn !== bConn) {
        return aConn - bConn
      }
      const aSame = a.communityId === targetNode.communityId ? 0 : 1
      const bSame = b.communityId === targetNode.communityId ? 0 : 1
      return aSame !== bSame
        ? aSame - bSame
        : b.evidenceCount - a.evidenceCount || a.label.localeCompare(b.label)
    })
  return ordered
    .slice(0, 7)
    .map((node) => ({ id: node.id, label: displayLabels.get(node.id) ?? node.label }))
}

/** Projects the selected node or edge plus matching hits into Inspector view data. */
export function buildWorldInspectorModel(args: {
  selection: WorldSelection | null
  page: WorldPage | null
  detailHits: readonly WorldHit[]
  displayLabels: ReadonlyMap<string, string>
  watchedAssets: readonly { id: string; asset: Asset }[]
  locale: string
  t: Translate
}): WorldInspectorModel | null {
  const { selection, page, detailHits, displayLabels, watchedAssets, locale, t } = args
  if (!selection || !page) {
    return null
  }
  const allHits = mergeDedupedHits(page.hits, detailHits)

  if (selection.kind === 'node') {
    const node = page.nodes.find((candidate) => candidate.id === selection.id)
    if (!node) {
      return null
    }
    const title =
      displayLabels.get(node.id) ??
      sanitizeWorldLabel(node.label, node.id, allHits, watchedAssets, locale, t)
    const matchedHits = allHits.filter((hit) => hitMatchesNode(hit, node, displayLabels))
    const { contestedGroups, contestedStatements } = buildContestedGroups(matchedHits)
    const evidenceHits = matchedHits.filter((hit) => !hit.contested).sort(sortWitnesses)
    const highestRank = highestAuthorityRank(node.authorityRanks)
    const subtitle =
      node.kind === 'supernode'
        ? t('investment.worldCanvas.clusterCount', '{{count}} entities', {
            count: node.memberCount
          })
        : t(
            'investment.worldCanvas.entityMetaSummary',
            'Connected entities {{degree}} · Facts {{evidence}}',
            { degree: node.degree, evidence: node.evidenceCount }
          )
    return {
      kind: node.kind,
      id: node.id,
      title,
      subtitle,
      allCited: node.allCited,
      authorityRanks: node.authorityRanks,
      highestRank,
      taint: classifyOriginTaint(node.originTaintJson),
      contestedCount: node.contestedCount,
      evidenceCount: node.evidenceCount,
      communityId: node.communityId,
      ...(node.kind === 'supernode'
        ? { memberCount: node.memberCount, topLabels: node.topLabels }
        : {}),
      contestedGroups,
      contestedStatements,
      evidenceHits,
      observations: matchedHits.filter((hit) => hit.observation),
      chartSymbol: resolveChartSymbolForNode(node, allHits, watchedAssets, locale),
      peers: collectPeerCandidates(node, page, displayLabels, allHits)
    }
  }

  const edge = page.edges.find((candidate) => candidate.id === selection.id)
  if (!edge) {
    return null
  }
  const subtitle = `${displayLabels.get(edge.from) ?? edge.from} → ${displayLabels.get(edge.to) ?? edge.to}`
  const matchedHits = allHits.filter((hit) => hitMatchesEdge(hit, edge))
  const { contestedGroups, contestedStatements } = buildContestedGroups(matchedHits)
  const evidenceHits = matchedHits.filter((hit) => !hit.contested).sort(sortWitnesses)
  const highestRank = highestAuthorityRank(edge.authorityRanks)
  return {
    kind: edge.kind,
    id: edge.id,
    title: edge.label,
    subtitle,
    allCited: edge.allCited,
    authorityRanks: edge.authorityRanks,
    highestRank,
    taint: classifyOriginTaint(edge.originTaintJson),
    contestedCount: edge.contestedCount,
    evidenceCount: edge.evidenceCount,
    communityId: null,
    contestedGroups,
    contestedStatements,
    evidenceHits,
    observations: allHits.filter(
      (hit) => hit.observation && (hit.fromId === edge.from || hit.fromId === edge.to)
    ),
    chartSymbol: null,
    peers: []
  }
}
