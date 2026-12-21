import { botOfSession } from '../../bots/bot-session-tabs'
import { readBotTurn } from '../../runtime/rpc/methods/orchestration/messaging/bot-turn-read'
import { turnActsForOwner } from '../../bots/bot-request-asker'
import { chatPaneKey } from '../../../shared/agent-session/view/structured-agent-session-projection'
import { z } from 'zod'
import type { mainProcessState } from '../../startup/main-process-state'
import type { Bot } from '../../../shared/bot-types'
import { isBotGroupMemberSession } from '../../../shared/bots/bot-group'
import { privateBot } from '../../../shared/loupist/private-bot'
import { ManagedApp } from '../../../shared/rpc-contract/bots-tools-params'
import type { ReadGrantPreview } from '../../../shared/loupist/bridge'
import {
  isMcpServerOnInWorkspace,
  mcpServerWorkspaceKeyOf,
  McpServerWorkspacesSchema
} from '../../../shared/mcp-servers/mcp-servers'
import { botHomeFolder } from '../../bots/bot-home'
import { readBotToolServers } from '../../bots/bot-tools-file'
import { newBotToolCredentialId } from '../../bots/bot-tool-credentials'
import { readBotToolCredentialsReader } from '../../bots/bot-tool-credentials-async'
import { entryById, storedView, changeHostEntries } from '../../mcp-servers/mcp-host-list'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { key, requireThat } from '../contract'
import { resolveWatchOwner } from '../watchlist-owner'
import { connections } from './index'
import { addInvestmentApp, matchingReadAccount, parseSetup, registerProfile } from './setup'

export function privateRecipient(bot: Bot, session?: string) {
  return (
    bot.hostId === 'local' &&
    privateBot(bot) &&
    !bot.sharedFrom &&
    !bot.slackMirror &&
    (!session || !isBotGroupMemberSession(session))
  )
}

export async function investmentGrants(
  runtime: OrcaRuntimeService,
  store: NonNullable<typeof mainProcessState.store>,
  raw: unknown,
  current: () => boolean,
  signal: AbortSignal
): Promise<ReadGrantPreview> {
  const { profileId, apply } = z
    .strictObject({
      profileId: z.string().min(1),
      apply: z
        .strictObject({
          review: z.string(),
          bots: z.array(z.string()).max(128),
          workspaces: z.array(z.string()).max(128),
          rotate: ManagedApp.optional()
        })
        .optional()
    })
    .parse(raw)
  const folder = mcpHostListFolder()
  const { server } = await entryById(folder, profileId)
  requireThat('url' in server && server.credential?.startsWith('investment_profile_'), 'denied')
  const source = connections.get(server.url)
  requireThat(source && !source.orders && source.app.kind !== 'local', 'denied')
  const profile = await storedView(folder, profileId)

  const check = () => current() && !signal.aborted && folder === mcpHostListFolder()
  const rows = await Promise.all(
    store
      .getBots()
      .filter((b) => b.hostId === 'local' && !b.sharedFrom)
      .map(async (bot) => {
        const live = () =>
          check() &&
          store
            .getBots()
            .some(
              (b) =>
                b.id === bot.id &&
                b.createdAt === bot.createdAt &&
                b.folder === bot.folder &&
                privateRecipient(b) &&
                b.investmentSource?.fingerprint === bot.investmentSource?.fingerprint
            )
        const home = botHomeFolder(bot)
        const existing = (await readBotToolServers(home)).find((s) => s.name === server.name)
        const link = existing && 'url' in existing ? existing.credential : undefined
        const grant =
          link && link.startsWith('investment_link_')
            ? (await readBotToolCredentialsReader(home)).credential(link)
            : undefined
        const linked =
          !!grant && grant.source === 'investment' && grant.headers.profile === server.credential
        const orders = !!(existing && 'url' in existing && connections.get(existing.url)?.orders)
        const eligible = live() && (!existing || (linked && !orders && grant?.url === server.url))
        const binding =
          eligible && bot.investmentSource
            ? await resolveWatchOwner(runtime, store, 'id:@source', {
                source: bot.investmentSource,
                current: live,
                projectId: bot.projectId
              }).catch(() => undefined)
            : undefined
        const workspace = binding && mcpServerWorkspaceKeyOf(binding.workspace)
        return {
          bot,
          live,
          binding,
          link,
          workspace,
          view: {
            id: bot.id,
            name: bot.name,
            linked,
            orders,
            eligible,
            ...(workspace && binding
              ? {
                  workspace: binding.projectName
                    ? `${binding.projectName} · ${binding.directory}`
                    : binding.directory,
                  enabled: isMcpServerOnInWorkspace(profile.workspaces, workspace)
                }
              : {})
          }
        }
      })
  )
  requireThat(check(), 'denied')
  const bots = rows.map((r) => r.view).filter((b) => b.linked || b.eligible)
  const review = key(
    'investment.read',
    server.credential,
    profile.workspaces,
    rows.map((r) => [r.bot.createdAt, r.view, r.link, r.binding?.fingerprint])
  )
  if (!apply) {
    return { review, bots, workspaces: profile.workspaces }
  }
  requireThat(review === apply.review, 'stale')
  const selected = rows.filter((r) => apply.bots.includes(r.bot.id))
  const spaces = rows.filter((r) => apply.workspaces.includes(r.bot.id))
  requireThat(
    selected.length === apply.bots.length &&
      spaces.length === apply.workspaces.length &&
      [...selected, ...spaces].every((r) => r.view.eligible && r.live()) &&
      spaces.every((r) => r.workspace && r.binding?.current()),
    'denied'
  )
  let credential = server.credential!
  if (apply.rotate) {
    const saved = (await readBotToolCredentialsReader(folder)).credential(credential)
    requireThat(
      saved &&
        saved.url === server.url &&
        apply.rotate.replace &&
        apply.rotate.id === source.app.id &&
        matchingReadAccount(source, saved.headers, parseSetup(apply.rotate)) &&
        selected.every((r) => r.view.linked) &&
        check(),
      'INVESTMENT_VERIFY'
    )
    const replacement = `investment_profile_${newBotToolCredentialId()}`
    await registerProfile(apply.rotate, undefined, signal, {
      expected: credential,
      credential: replacement
    })
    credential = replacement
  }
  if (spaces.length) {
    const scopes = spaces.map((r) => r.workspace!)
    await changeHostEntries(folder, (entries) => {
      const entry = entries.find((e) => e.id === profileId)
      requireThat(
        check() &&
          entry &&
          'url' in entry.server &&
          entry.server.credential === credential &&
          spaces.every((r) => r.live() && r.binding?.current()),
        'stale'
      )
      const old = profile.workspaces
      const workspaces = McpServerWorkspacesSchema.parse({
        ...old,
        on: [...new Set([...old.on, ...scopes])],
        off: old.off.filter((k) => !scopes.includes(k))
      })
      requireThat(
        JSON.stringify(entry.extras.workspaces ?? { later: true, on: [], off: [] }) ===
          JSON.stringify(old),
        'stale'
      )
      return entries.map((e) => (e === entry ? { ...e, extras: { ...e.extras, workspaces } } : e))
    })
    runtime.notifyMcpServersChanged()
  }
  for (const row of selected) {
    const { botToolsHome } = await import('../../runtime/rpc/methods/bots-tools')
    const home = await botToolsHome(runtime, row.bot)
    requireThat(row.live(), 'denied')
    await addInvestmentApp(
      home,
      {
        provider: 'investment',
        id: source.app.id,
        fields: {},
        replace: row.view.linked,
        options: { profileId, orders: false, environment: source.environment }
      },
      true,
      signal,
      { credential, link: row.link, current: row.live }
    )
  }
  if (apply.rotate) {
    runtime.notifyMcpServersChanged()
  }
  return investmentGrants(runtime, store, { profileId }, current, signal)
}

export function investmentAudience(state: typeof mainProcessState, current: () => boolean) {
  return async (id: string, session: string, calling: boolean) => {
    const runtime = state.core.runtime
    const bot = runtime && botOfSession(runtime.bots, session)
    if (
      !runtime ||
      !runtime.bots.enabled() ||
      !current() ||
      !bot ||
      bot.id !== id ||
      !privateRecipient(bot, session) ||
      runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(session)) ||
      runtime.teammateChatTabSessionIds().has(session)
    ) {
      return
    }
    if (!calling) {
      return session
    }
    const { turn, conversation } = await readBotTurn(runtime, runtime.getOrchestrationDb(), session)
    if (
      !conversation &&
      turnActsForOwner(turn) &&
      !turn.wokenAt &&
      !turn.actingOnRequestId &&
      (turn.automationRun ? turn.privateRunId : turn.typedByPerson) &&
      current()
    ) {
      return turn.turnItemId
    }
    return undefined
  }
}
