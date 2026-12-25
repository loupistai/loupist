import {
  knowledgeViews,
  viewEntity,
  type InvestmentScope,
  type InvestmentView
} from './investment-state'
import type { Translate } from '@/i18n/use-translate'

export type WorkspaceObjectKind =
  | 'chart'
  | 'world'
  | 'knowledge'
  | 'portfolio'
  | 'watchlist'
  | 'lens'
  | 'setup'

export type WorkspaceObjectRef = {
  kind: WorkspaceObjectKind
  objectId: string
  revision?: string
  label?: string
  viewId?: string
  graph?: true
  sampleId?: string
}

export type ParsedInvestmentEntity = {
  host: string
  ownerKind: 'project' | 'bot'
  owner: string
  instance?: string
  ref: WorkspaceObjectRef
  legacyView?: InvestmentView
}

const SINGLETON_TO_LEGACY_VIEW: Partial<Record<WorkspaceObjectKind, InvestmentView>> = {
  setup: 'setup',
  watchlist: 'watch',
  portfolio: 'portfolio',
  world: 'world',
  lens: 'lens'
}

function legacyViewToObjectKind(view: InvestmentView): WorkspaceObjectKind {
  return view === 'watch' ? 'watchlist' : view
}

function isDefaultSingletonRef(ref: WorkspaceObjectRef): InvestmentView | null {
  const legacy = SINGLETON_TO_LEGACY_VIEW[ref.kind]
  if (!legacy) {
    return null
  }
  const matchesSingletonId =
    ref.objectId === ref.kind || (ref.kind === 'watchlist' && ref.objectId === 'watch')
  if (
    !matchesSingletonId ||
    ref.revision ||
    (ref.viewId && !(ref.kind === 'world' && ref.viewId === 'graph')) ||
    ref.sampleId
  ) {
    return null
  }
  return legacy
}

/** Encodes a workspace object ref into a tab entityId while preserving legacy singleton routes. */
export function objectEntityId(scope: InvestmentScope, ref: WorkspaceObjectRef): string {
  const legacy = isDefaultSingletonRef(ref)
  if (legacy) {
    return viewEntity(scope, legacy)
  }
  // Never serialize private file paths, excerpts, or holdings into layout identity.
  return JSON.stringify([
    'investment-v2',
    scope.host,
    scope.kind,
    scope.owner,
    scope.instance ?? null,
    ref.kind,
    ref.objectId,
    ref.revision ?? '',
    ref.viewId ?? '',
    ref.sampleId ?? ''
  ])
}

const ALL_LEGACY_VIEWS: readonly InvestmentView[] = [
  'setup',
  'watch',
  'portfolio',
  ...knowledgeViews
]

const KIND_BY_NAME: Record<string, WorkspaceObjectKind> = {
  chart: 'chart',
  world: 'world',
  knowledge: 'knowledge',
  portfolio: 'portfolio',
  watchlist: 'watchlist',
  lens: 'lens',
  setup: 'setup'
}

function asLegacyView(value: unknown): InvestmentView | null {
  return typeof value === 'string'
    ? (ALL_LEGACY_VIEWS.find((candidate) => candidate === value) ?? null)
    : null
}

function asObjectKind(value: unknown): WorkspaceObjectKind | null {
  return typeof value === 'string' && Object.hasOwn(KIND_BY_NAME, value)
    ? KIND_BY_NAME[value]
    : null
}

/** Parses legacy `investment` and versioned `investment-v2` tab entityIds. */
export function parseInvestmentEntityId(entityId: string): ParsedInvestmentEntity | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(entityId)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) {
    return null
  }
  if (parsed[0] === 'investment' && parsed.length === 6) {
    const [, host, ownerKind, owner, instance, rawView] = parsed
    const legacyView = asLegacyView(rawView)
    if (
      typeof host !== 'string' ||
      (ownerKind !== 'project' && ownerKind !== 'bot') ||
      typeof owner !== 'string' ||
      (instance !== undefined && instance !== null && typeof instance !== 'string') ||
      !legacyView
    ) {
      return null
    }
    const kind = legacyViewToObjectKind(legacyView)
    return {
      host,
      ownerKind,
      owner,
      instance: instance ?? undefined,
      ref: { kind, objectId: legacyView },
      legacyView
    }
  }
  if (parsed[0] === 'investment-v2' && parsed.length === 10) {
    const [, host, ownerKind, owner, instance, kind, objectId, revision, viewId, sampleId] = parsed
    const objectKind = asObjectKind(kind)
    if (
      typeof host !== 'string' ||
      (ownerKind !== 'project' && ownerKind !== 'bot') ||
      typeof owner !== 'string' ||
      (instance !== null && typeof instance !== 'string') ||
      !objectKind ||
      typeof objectId !== 'string' ||
      !objectId
    ) {
      return null
    }
    return {
      host,
      ownerKind,
      owner,
      instance: instance ?? undefined,
      ref: {
        kind: objectKind,
        objectId,
        ...(typeof revision === 'string' &&
        revision &&
        !(objectKind === 'chart' && isEmptyChartObjectId(objectId))
          ? { revision }
          : {}),
        ...(typeof viewId === 'string' &&
        viewId &&
        !(
          objectKind === 'world' &&
          objectId === 'world' &&
          viewId === 'graph' &&
          !revision &&
          !sampleId
        )
          ? { viewId }
          : {}),
        ...(typeof sampleId === 'string' && sampleId ? { sampleId } : {})
      },
      ...(SINGLETON_TO_LEGACY_VIEW[objectKind]
        ? { legacyView: SINGLETON_TO_LEGACY_VIEW[objectKind] }
        : {})
    }
  }
  return null
}

export function isPortfolioDestination(ref: WorkspaceObjectRef): boolean {
  return (
    ref.kind === 'portfolio' &&
    !ref.revision &&
    !ref.sampleId &&
    (ref.viewId === 'selection' || (!ref.viewId && ref.objectId === 'portfolio'))
  )
}

export function isWorldDestination(ref: WorkspaceObjectRef): boolean {
  return (
    ref.kind === 'world' &&
    !ref.revision &&
    !ref.sampleId &&
    (ref.viewId === 'entity' || (!ref.viewId && ref.objectId === 'world'))
  )
}

export function isWorldTab(scope: InvestmentScope, entityId: string): boolean {
  return matchesTab(scope, entityId, isWorldDestination)
}

export function isPortfolioTab(scope: InvestmentScope, entityId: string): boolean {
  return matchesTab(scope, entityId, isPortfolioDestination)
}

function matchesTab(
  scope: InvestmentScope,
  entityId: string,
  matches: (ref: WorkspaceObjectRef) => boolean
): boolean {
  const parsed = parseInvestmentEntityId(entityId)
  return (
    !!parsed &&
    matches(parsed.ref) &&
    parsed.host === scope.host &&
    parsed.ownerKind === scope.kind &&
    parsed.owner === scope.owner &&
    parsed.instance === scope.instance
  )
}

export const EMPTY_CHART_OBJECT_ID = '__empty__'

export function isEmptyChartObjectId(objectId: string | undefined | null): boolean {
  return !objectId || objectId === EMPTY_CHART_OBJECT_ID
}

export function defaultChartRef(t?: Translate): WorkspaceObjectRef {
  return {
    kind: 'chart',
    objectId: EMPTY_CHART_OBJECT_ID,
    label: t ? t('investment.tree.charts', 'Charts') : 'Charts'
  }
}

export function localizedWorkspaceObjectKindLabel(
  kind: string | undefined,
  t: Translate,
  objectId?: string
): string | null {
  if (!kind) {
    return null
  }
  switch (kind) {
    case 'watchlist':
      return t('investment.watch', 'Watchlist')
    case 'portfolio':
      return t('investment.portfolio', 'Portfolio')
    case 'chart':
      return isEmptyChartObjectId(objectId) ? t('investment.tree.charts', 'Charts') : null
    case 'world':
      return 'World'
    case 'lens':
      return 'Lens'
    case 'knowledge':
      return t('investment.knowledge', 'Knowledge')
    default:
      return null
  }
}
