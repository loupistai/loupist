import { useState, useEffect } from 'react'
import { useIntlLocale } from '@/i18n/use-translate'
import { botHostTarget } from '@/lib/bot-hosts'
import { readMcpServerList } from '@/runtime/mcp-servers/mcp-servers-client'
import { onMcpServersChanged } from '@/lib/mcp-servers-changed-window-event'
import { useInvestmentProjectWorkspace } from '../../investment/investment-bot-project'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { McpServer } from '../../../../../shared/mcp-servers/mcp-servers'
import { useBotHostHas } from '@/lib/bot-host-status'
import { BOTS_TEMPLATES_RUNTIME_CAPABILITY } from '../../../../../shared/bot-runtime-capabilities'
import {
  botTemplate,
  type BotTemplateSkill,
  type BotTemplate
} from '../../../../../shared/bots/bot-templates'
import {
  inferTemplateMarketScope,
  resolveTemplateConnectors,
  type MarketHint,
  type MarketScope
} from '../../../../../shared/bots/bot-template-connectors'

async function projectMarkets(workspace: string): Promise<MarketHint[]> {
  const api = window.api?.loupist
  const selector = `id:${workspace}`
  const [watch, portfolio] = await Promise.all([
    api?.programListings?.(selector).catch(() => []),
    api
      ?.portfolio({ action: 'list', selector, requestId: createNonSecureContextUuid() })
      .catch(() => null)
  ])
  return [
    ...(watch ?? []).map(({ asset }) => asset),
    ...(portfolio?.books ?? []).flatMap((book) =>
      book.positions
        .filter((p) => !p.isCash)
        .map(({ market, currency, name }) => ({ market, currency, name }))
    )
  ]
}

export function useTemplateMarket(
  hostId: ExecutionHostId,
  projectId: string | undefined,
  enabled: boolean
) {
  const locale = useIntlLocale()
  const workspace = useInvestmentProjectWorkspace(
    enabled && hostId === 'local' ? projectId : undefined
  )
  const [data, setData] = useState<{ hostId: ExecutionHostId; servers: McpServer[] }>()
  const [hints, setHints] = useState<{ workspace: string; assets: MarketHint[] }>()
  useEffect(() => {
    if (!enabled) {
      return
    }
    let latest: ReturnType<typeof readMcpServerList> | undefined
    const load = () => {
      const request = readMcpServerList(botHostTarget(hostId))
      latest = request
      void request
        .then(
          (list) => list.servers,
          () => []
        )
        .then((servers) => {
          if (latest === request) {
            setData({ hostId, servers })
          }
        })
    }
    load()
    const stop = onMcpServersChanged(load, hostId)
    return () => {
      latest = undefined
      stop()
    }
  }, [hostId, enabled])
  const servers = enabled && data?.hostId === hostId ? data.servers : []
  const hasProfiles = servers.some((s) => s.managed?.provider === 'investment')
  useEffect(() => {
    if (!workspace || hasProfiles) {
      return
    }
    let current = true
    void projectMarkets(workspace).then((assets) => {
      if (current) {
        setHints({ workspace, assets })
      }
    })
    return () => {
      current = false
    }
  }, [workspace, hasProfiles])
  const assets = workspace && hints?.workspace === workspace ? hints.assets : []
  return { servers, scope: inferTemplateMarketScope(servers, assets, locale) }
}

type Overrides = { key: string; scope: MarketScope; checked: Record<string, boolean> }
export function useTemplateSources(
  template: BotTemplate | null,
  hostId: ExecutionHostId,
  projectId: string | undefined
) {
  const market = useTemplateMarket(hostId, projectId, !!template?.connectorSlots)
  const key = JSON.stringify([template?.id, hostId, projectId])
  const [state, set] = useState<Overrides>()
  const selected = state?.key === key ? state : undefined
  const scope = selected?.scope ?? market.scope
  const rows = resolveTemplateConnectors(template, market.servers, scope).map((row) => ({
    ...row,
    checked: row.available && (selected?.checked[row.app.id] ?? row.checked)
  }))
  return {
    rows,
    scope,
    dirty: !!selected,
    connectorIds: rows.filter((r) => r.checked).map((r) => r.app.id),
    select: (scope: MarketScope) => set({ key, scope, checked: selected?.checked ?? {} }),
    toggle: (id: string, on: boolean) =>
      set({ key, scope, checked: { ...selected?.checked, [id]: on } }),
    reset: () => set(undefined)
  }
}

export function useNewBotTemplate(
  templateId: string | undefined,
  hostId: ExecutionHostId,
  projectId: string | undefined
) {
  const template = botTemplate(templateId)
  const templatePackages = useBotHostHas(hostId, BOTS_TEMPLATES_RUNTIME_CAPABILITY)
  const sources = useTemplateSources(templatePackages ? template : null, hostId, projectId)
  const [kept, setKept] = useState<ReadonlySet<BotTemplateSkill>>(
    () => new Set(template?.skills ?? [])
  )
  const toggleSkill = (skill: BotTemplateSkill, on: boolean) =>
    setKept(new Set(on ? [...kept, skill] : [...kept].filter((s) => s !== skill)))
  return { template, templatePackages, kept, sources, toggleSkill }
}
