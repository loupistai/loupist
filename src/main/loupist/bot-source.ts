import { normalizeBotProjectUpdate } from '../../shared/bots/bot-project-context'
import { botMemoryDate } from '../../shared/bot-memory-lines'
import { quickAddBotMemoryChange } from '../../shared/bot-memory-quick-add'
import type { Bot } from '../../shared/bot-types'
import type { InvestmentSourceRequest } from '../../shared/rpc-contract/investment-params'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { botHomeFolder } from '../bots/bot-home'
import type { RpcContext } from '../runtime/rpc/core'
import type { mainProcessState } from '../startup/main-process-state'
import type { MarketReader } from './bot-market-read'
import { key, requireThat } from './contract'
import { resolveWatchOwner } from './watchlist-owner'

type Binding = Awaited<ReturnType<typeof resolveWatchOwner>>
type Choice = { project?: string; workspace: string; choice: string; singleWorkspace?: boolean }
type Entry = { binding: Binding; label: Choice }
type Catalog = (
  bot: Bot,
  mode: 'saved' | 'hint' | 'list' | 'set' | 'initial',
  ctx?: RpcContext,
  choice?: string
) => Promise<Entry[]>
let catalog: Catalog | undefined
export let botSystemLocale: string | undefined

export function registerBotSources(
  runtime: NonNullable<typeof mainProcessState.core.runtime>,
  store: NonNullable<typeof mainProcessState.store>,
  active: () => boolean,
  locale?: string
) {
  const recent = new Map<
    string,
    { at: number; createdAt: number; project?: string; selected?: number; entries: Entry[] }
  >()
  const list: Catalog = async (bot, mode, ctx, choice) => {
    const savedOnly = mode === 'saved'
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
    const previous = recent.get(bot.id)
    const cached =
      previous &&
      previous.createdAt === bot.createdAt &&
      previous.project === bot.projectId &&
      previous.selected === bot.investmentSource?.selectedAt &&
      Date.now() - previous.at < 5 * 60_000
        ? previous.entries
        : undefined
    if (mode === 'hint' && cached?.length && cached.every((entry) => entry.binding.current())) {
      return cached
    }
    const candidate =
      mode === 'set' ? cached?.find((entry) => entry.label.choice === choice) : undefined
    const rows = new Map<string, { name: string; main?: boolean; activity?: number }>()
    const id = savedOnly ? bot.investmentSource?.workspace : candidate?.binding.workspace
    if (id) {
      const row = await runtime.showManagedWorktree(`id:${id}`, 'local')
      rows.set(id, { name: row.displayName })
    } else {
      const { worktrees } = await runtime.listManagedWorktrees(undefined, Number.MAX_SAFE_INTEGER)
      for (const w of worktrees) {
        if ((!w.hostId || w.hostId === 'local') && !w.isArchived && !w.botOwner) {
          rows.set(w.id, {
            name: w.displayName,
            main: w.isMainWorktree,
            activity: w.lastActivityAt
          })
        }
      }
      for (const f of store.getFolderWorkspaces()) {
        if (
          !f.connectionId &&
          !f.isArchived &&
          !f.botOwner &&
          (!f.executionHostId || f.executionHostId === 'local')
        ) {
          rows.set(folderWorkspaceKey(f.id), { name: f.name, activity: f.lastActivityAt })
        }
      }
    }
    const reader = {
      projectId: bot.projectId,
      source: savedOnly ? bot.investmentSource : undefined,
      current
    }
    const choices: Entry[] = []
    for (const [id, { name }] of rows) {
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
    const entries = choices.filter(({ binding }) => binding.current())
    if (mode === 'initial' || mode === 'hint' || mode === 'list') {
      const projects = Map.groupBy(entries, ({ binding }) => binding.owner.id)
      for (const { binding, label } of entries) {
        label.singleWorkspace = projects.get(binding.owner.id)?.length === 1
      }
    }
    if (mode === 'initial') {
      return entries.sort(({ binding: a }, { binding: b }) => {
        const left = rows.get(a.workspace)!
        const right = rows.get(b.workspace)!
        return (
          Number(!!right.main) - Number(!!left.main) ||
          (right.activity ?? 0) - (left.activity ?? 0) ||
          a.workspace.localeCompare(b.workspace)
        )
      })
    }
    if (mode === 'hint' || mode === 'list') {
      if (recent.size >= 32) {
        recent.delete(recent.keys().next().value!)
      }
      recent.set(bot.id, {
        at: Date.now(),
        createdAt: bot.createdAt,
        project: bot.projectId,
        selected: bot.investmentSource?.selectedAt,
        entries
      })
    }
    return entries
  }
  catalog = list
  botSystemLocale = locale
  return () => {
    if (catalog === list) {
      catalog = undefined
      botSystemLocale = undefined
    }
  }
}

export async function initialSourceBinding(bot: Bot, ctx: RpcContext) {
  const entries = await catalog?.(bot, 'initial', ctx)
  return entries?.find(({ binding }) => binding.owner.id === bot.projectId)?.binding
}

export async function sourceHint(bot: Bot) {
  const entries = bot.investmentSource && (await catalog?.(bot, 'hint').catch(() => undefined))
  const label = entries?.find(
    (e) => bot.investmentSource?.fingerprint === e.binding.fingerprint
  )?.label
  if (!label) {
    return
  }
  const { project, workspace, singleWorkspace } = label
  return project && !singleWorkspace && project !== workspace
    ? `${project} › ${workspace}`
    : (project ?? workspace)
}

async function rememberCriterion(ctx: RpcContext, saved: Bot, request: InvestmentSourceRequest) {
  if (request.action !== 'source-set' || !request.remember) {
    return
  }
  const criterion = request.remember
  // Selecting a different source retires the previous reader.
  const { marketReader } = await import('./bot-market-read')
  const reader = await marketReader(ctx, request)
  const sessionId = saved.chatSessionId
  requireThat(
    reader &&
      'bot' in reader &&
      sessionId &&
      reader.bot.id === saved.id &&
      reader.bot.createdAt === saved.createdAt &&
      reader.bot.chatSessionId === sessionId &&
      saved.investmentSource &&
      reader.bot.investmentSource?.fingerprint === saved.investmentSource.fingerprint &&
      reader.bot.investmentSource.selectedAt === saved.investmentSource.selectedAt &&
      catalog,
    'Source changed. Check the linked project again.'
  )
  const [source] = await catalog(saved, 'saved', ctx)
  const check = () => requireThat(reader.current() && source?.binding.current(), 'denied')
  check()
  let stated = false
  try {
    await ctx.runtime.bots.memory.change(
      saved.id,
      botHomeFolder(saved),
      { kind: 'chat', sessionId, source: null },
      (file) => {
        const asked = quickAddBotMemoryChange(file, criterion, botMemoryDate(new Date()))
        stated = asked.stated
        return asked.change
      },
      async () => check(),
      ctx.signal
    )
  } catch {
    check()
    return 'not-saved'
  }
  check()
  return stated ? 'already-saved' : 'saved'
}

export async function updateBotSource(
  request: InvestmentSourceRequest,
  ctx: RpcContext,
  reader?: MarketReader & { bot: Bot },
  linkProject = false
) {
  requireThat(reader && catalog && reader.current(), 'Choose a source in the private bot chat.')
  const { bot } = reader
  const entries =
    request.action === 'source-clear'
      ? []
      : await catalog(
          bot,
          request.action === 'source-set' ? 'set' : 'list',
          ctx,
          request.action === 'source-set' ? request.choice : undefined
        )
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
      'Source changed. Check the linked project again.'
    )
    const projectId =
      linkProject && !live.projectId && selected && 'displayName' in selected.binding.owner
        ? selected.binding.owner.id
        : undefined
    if (!projectId && live.investmentSource?.fingerprint === selected?.binding.fingerprint) {
      return null
    }
    return {
      ...(projectId && normalizeBotProjectUpdate(live.projectId, { projectId })),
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
  if (linkProject && bot.projectId !== saved.projectId) {
    const sync = await import('../bots/bot-project-changes')
    await sync.revokeBotProjectAccess(ctx.runtime, saved)
    await sync.refreshBotProjectSkills(ctx.runtime, saved)
  }
  const memory = await rememberCriterion(ctx, saved, request)
  return {
    ...(memory ? { memory } : {}),
    ...(selected
      ? { readWith: '--workspace id:@source', workerTarget: `id:${selected.binding.workspace}` }
      : {}),
    selected: selected
      ? { project: selected.label.project, workspace: selected.label.workspace }
      : null
  }
}
