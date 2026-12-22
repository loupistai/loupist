import type { MarketReader } from './bot-market-read'
import type { ChartSummary } from '../../shared/chart'
import { chartLink } from '../../shared/loupist/object-link'
import { watchChartId } from '../../shared/watch-listing'
import { randomUUID } from 'node:crypto'
import type { InvestmentRequest } from '../../shared/rpc-contract/investment-params'
import type { createAssetProfile } from './asset-session'
import { candidateRef, watchEntityRef } from './asset-cache/entity-ref'
import { requireThat } from './contract'

type Session = NonNullable<ReturnType<ReturnType<typeof createAssetProfile>['connect']>>
type Control = (
  request: InvestmentRequest,
  reader?: MarketReader,
  ownerAdd?: boolean,
  signal?: AbortSignal
) => ReturnType<typeof runWatchCommand>
let control: Control | undefined

export function registerInvestmentControl(handler: Control) {
  control = handler
  return () => {
    if (control === handler) {
      control = undefined
    }
  }
}

export async function runInvestmentRequest(
  request: InvestmentRequest,
  reader?: MarketReader,
  ownerAdd = false,
  signal?: AbortSignal
) {
  requireThat(control, 'Desktop investment service unavailable')
  return control(request, reader, ownerAdd, signal)
}

export async function runWatchCommand(
  session: Session,
  command: InvestmentRequest,
  readCharts: (ids: string[]) => Promise<Map<string, ChartSummary>>,
  localLinks: boolean
) {
  const { grantId } = session
  const requestId = 'requestId' in command ? command.requestId : randomUUID()
  if (command.action === 'search') {
    const reply = await session.request({
      action: 'search',
      grantId,
      query: command.query,
      kind: command.lookup,
      online: !!command.lookup,
      market: command.market,
      currency: command.currency
    })
    requireThat(reply?.action === 'matches', 'Asset catalog unavailable')
    return {
      lookup: reply.lookup,
      matches: reply.matches.map(({ candidate, stale }) => ({
        ...candidate,
        stale,
        entityRef: stale ? undefined : candidateRef(candidate)
      }))
    }
  }
  const expectedRevision = command.action === 'list' ? undefined : command.expectedRevision
  let token: string | undefined
  let lookup: string | undefined
  let alternatives
  if (
    command.action === 'add' &&
    (command.ticker ||
      (!command.market && !command.currency && /^[A-Z0-9]{12}$/.test(command.name)))
  ) {
    const reply = await session.request({
      action: 'search',
      grantId,
      query: command.ticker ?? command.name,
      kind: command.ticker ? 'ticker' : 'figi',
      market: command.market,
      currency: command.currency,
      online: !!command.lookup && !!command.ticker
    })
    if (reply?.action === 'matches') {
      lookup = reply.lookup
      const [first] = reply.matches
      if (
        first &&
        !first.stale &&
        reply.matches.length === 1 &&
        (!command.ticker ||
          (command.market &&
            command.currency &&
            first.candidate.marketSector === 'Equity' &&
            first.candidate.securityType === 'Common Stock')) &&
        !(command.updateId && !command.market && !command.currency)
      ) {
        token = first.token
      } else if (first) {
        alternatives = reply.matches.map(({ candidate, stale }) => ({ ...candidate, stale }))
      }
    } else {
      lookup = 'offline'
    }
  }
  const request =
    command.action === 'list'
      ? { action: 'read' }
      : command.action === 'remove'
        ? { action: 'remove', id: command.id, expectedRevision }
        : {
            action: 'save',
            entry: {
              name: command.name,
              ticker: command.ticker,
              market: command.market ?? '',
              currency: command.currency ?? ''
            },
            updateId: command.updateId,
            token,
            expectedRevision
          }
  const result = await session.request({ ...request, grantId }, requestId)
  requireThat(
    result?.action !== 'changed',
    'stale_revision. Read the watchlist again before editing.'
  )
  requireThat(result?.action === 'list', 'Watchlist unavailable or entry missing')
  const { cursor, objectRef, revision, entries } = result
  const charts = entries.length ? await readCharts(entries.map(watchChartId)) : undefined
  requireThat(session.current(), 'Workspace unavailable')
  return {
    lookup,
    alternatives,
    cursor,
    objectRef,
    revision,
    requestId: result.requestId,
    entries: entries.map((entry) => {
      const chartId = watchChartId(entry)
      const chart = charts?.get(chartId)
      return {
        ...entry,
        entityRef: watchEntityRef(entry),
        chartId,
        link: localLinks ? `loupist:watchlist/${entry.id}` : undefined,
        hasChart: !!chart,
        barCount: chart?.barCount ?? 0,
        synthetic: chart?.synthetic,
        chartLink: chart && localLinks ? chartLink(chartId) : undefined
      }
    })
  }
}
