import { useState, useEffect } from 'react'
import { toast } from 'sonner'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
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
  const t = useTranslate()
  const [attempt, retry] = useState(0)
  const workspace = useInvestmentProjectWorkspace(
    enabled && hostId === 'local' ? projectId : undefined
  )
  const [data, setData] = useState<{
    hostId: ExecutionHostId
    workspace?: string
    servers: McpServer[]
    assets: MarketHint[]
    error?: string
  }>()
  useEffect(() => {
    if (!enabled) {
      setData(undefined)
      return
    }
    let latest: symbol | undefined
    const load = async () => {
      const request = Symbol()
      latest = request
      setData(undefined)
      let servers: McpServer[]
      try {
        servers = (await readMcpServerList(botHostTarget(hostId))).servers
      } catch {
        if (request === latest) {
          const error = t('investment.apps.loadFailed', 'Couldn’t load saved connections.')
          setData({ hostId, workspace, servers: [], assets: [], error })
          toast.error(error, {
            action: {
              label: t('settings.mcpServers.retry', 'Retry'),
              onClick: () => retry((n) => n + 1)
            }
          })
        }
        return
      }
      if (request !== latest) {
        return
      }
      const assets =
        workspace && !servers.some((s) => s.managed?.provider === 'investment')
          ? await projectMarkets(workspace)
          : []
      if (request === latest) {
        setData({ hostId, workspace, servers, assets })
      }
    }
    void load()
    const stop = onMcpServersChanged(() => void load(), hostId)
    return () => {
      latest = undefined
      stop()
    }
  }, [hostId, workspace, enabled, attempt, t])
  const current =
    enabled && data?.hostId === hostId && data.workspace === workspace ? data : undefined
  const servers = current?.servers ?? []
  return {
    error: current?.error,
    retry: () => retry((n) => n + 1),
    ready: !enabled || (!!current && !current.error),
    servers,
    scope: inferTemplateMarketScope(servers, current?.assets ?? [], locale)
  }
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
    checked: selected?.checked[row.app.id] ?? row.checked
  }))
  return {
    rows,
    scope,
    ready: market.ready,
    error: market.error,
    retry: market.retry,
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
