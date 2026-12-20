import type { Bot } from '../../shared/bot-types'
import type { InvestmentSourceRequest } from '../../shared/rpc-contract/investment-params'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import type { RpcContext } from '../runtime/rpc/core'
import type { mainProcessState } from '../startup/main-process-state'
import type { MarketReader } from './bot-market-read'
import { key, requireThat } from './contract'
import { resolveWatchOwner } from './watchlist-owner'

type Binding = Awaited<ReturnType<typeof resolveWatchOwner>>
type Choice = { project?: string; workspace: string; choice: string }
type Entry = { binding: Binding; label: Choice }
type Catalog = (bot: Bot, savedOnly: boolean, ctx?: RpcContext) => Promise<Entry[]>
let catalog: Catalog | undefined

export function registerBotSources(
  runtime: NonNullable<typeof mainProcessState.core.runtime>,
  store: NonNullable<typeof mainProcessState.store>,
  active: () => boolean
) {
  const list: Catalog = async (bot, savedOnly, ctx) => {
    const current = () => {
      const live = store.getBots().find((b) => b.id === bot.id)
      return (
        active() &&
        (!ctx || (ctx.runtime === runtime && !ctx.signal?.aborted)) &&
        live?.createdAt === bot.createdAt &&
        live.projectId === bot.projectId &&
        live.investmentSource?.selectedAt === bot.investmentSource?.selectedAt
      )
    }
    requireThat(current(), 'unavailable')
    const rows = new Map<string, string>()
    if (savedOnly && bot.investmentSource) {
      const id = bot.investmentSource.workspace
      const row = await runtime.showManagedWorktree(`id:${id}`, 'local')
      rows.set(id, row.displayName)
    } else {
      const { worktrees } = await runtime.listManagedWorktrees(undefined, Number.MAX_SAFE_INTEGER)
      for (const w of worktrees) {
        if ((!w.hostId || w.hostId === 'local') && !w.isArchived && !w.botOwner) {
          rows.set(w.id, w.displayName)
        }
      }
      for (const f of store.getFolderWorkspaces()) {
        if (
          !f.connectionId &&
          !f.isArchived &&
          !f.botOwner &&
          (!f.executionHostId || f.executionHostId === 'local')
        ) {
          rows.set(folderWorkspaceKey(f.id), f.name)
        }
      }
    }
    const reader = {
      projectId: bot.projectId,
      source: savedOnly ? bot.investmentSource : undefined,
      current
    }
    const choices: Entry[] = []
    for (const [id, name] of rows) {
      const binding = await resolveWatchOwner(runtime, store, `id:${id}`, reader).catch(() => null)
      if (!binding || binding.workspace !== id) {
        continue
      }
      const project = binding.projectName
      const workspace = name || project
      if (!workspace) {
        continue
      }
      const choice = key(
        'bot.source.choice',
        bot.id,
        bot.createdAt,
        bot.investmentSource?.selectedAt,
        binding.fingerprint,
        project,
        workspace
      ).slice(0, 16)
      choices.push({ binding, label: { project, workspace, choice } })
    }
    requireThat(current(), 'unavailable')
    return choices.filter(({ binding }) => binding.current())
  }
  catalog = list
  return () => {
    if (catalog === list) {
      catalog = undefined
    }
  }
}

export async function sourceHint(bot: Bot) {
  const entries = await catalog?.(bot, !!bot.investmentSource).catch(() => undefined)
  if (!entries || (bot.investmentSource && !entries.length)) {
    return undefined
  }
  return { choices: entries.slice(0, 8).map((e) => e.label), more: entries.length > 8 }
}

export async function updateBotSource(
  request: InvestmentSourceRequest,
  ctx: RpcContext,
  reader?: MarketReader & { bot: Bot }
) {
  requireThat(reader && catalog && reader.current(), 'Choose a source in the private bot chat.')
  const { bot } = reader
  const entries = request.action === 'source-clear' ? [] : await catalog(bot, false, ctx)
  requireThat(reader.current(), 'unavailable')
  if (request.action === 'source-list') {
    return {
      choices: entries.map(({ label, binding }) => ({
        ...label,
        selected: binding.fingerprint === bot.investmentSource?.fingerprint
      }))
    }
  }
  const selected =
    request.action === 'source-set'
      ? entries.find(({ label }) => label.choice === request.choice)
      : undefined
  requireThat(
    selected || request.action === 'source-clear',
    'Choice expired. Run loupist bot source list again.'
  )
  const saved = await ctx.runtime.bots.update(bot.id, (live) => {
    requireThat(
      reader.current() &&
        live.createdAt === bot.createdAt &&
        (!selected || selected.binding.current()),
      'Source changed. Check the available workspaces again.'
    )
    if (live.investmentSource?.fingerprint === selected?.binding.fingerprint) {
      return null
    }
    return {
      investmentSource: selected
        ? {
            workspace: selected.binding.workspace,
            fingerprint: selected.binding.fingerprint,
            selectedAt: Date.now()
          }
        : undefined
    }
  })
  requireThat(
    saved.investmentSource?.fingerprint === selected?.binding.fingerprint,
    'Source was not saved.'
  )
  return {
    selected: selected
      ? { project: selected.label.project, workspace: selected.label.workspace }
      : null
  }
}
