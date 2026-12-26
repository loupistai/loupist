import { z } from 'zod'
import type { mainProcessState } from '../../startup/main-process-state'
import { privateBot } from '../../../shared/loupist/private-bot'
import { ManagedApp } from '../../../shared/rpc-contract/bots-tools-params'
import type { ReadGrantPreview } from '../../../shared/loupist/bridge'
import { botToolsEpoch } from '../../bots/bot-tools-revision'
import { botToolNameTaken } from '../../bots/bot-tools-host'
import {
  isMcpServerOnInWorkspace,
  mcpServerWorkspaceKeyOf,
  McpServerWorkspacesSchema
} from '../../../shared/mcp-servers/mcp-servers'
import { botHomeFolder } from '../../bots/bot-home'
import { readBotToolsFile, hasInlineHeaders } from '../../bots/bot-tools-snapshot'
import { newBotToolCredentialId } from '../../bots/bot-tool-credentials'
import { readBotToolCredentialsReader } from '../../bots/bot-tool-credentials-async'
import { entryById, storedView, changeHostEntries } from '../../mcp-servers/mcp-host-list'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { key, requireThat } from '../contract'
import { resolveWatchOwner } from '../watchlist-owner'
import { connections, eligibleInvestmentBot, investmentTools } from './index'
import { addInvestmentApp, registerProfile } from './setup'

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
          reconnect: z.string().optional(),
          rotate: ManagedApp.optional()
        })
        .optional()
    })
    .parse(raw)
  const folder = mcpHostListFolder()
  const { server } = await entryById(folder, profileId)
  requireThat(
    'url' in server && server.credential && server.credential.startsWith('investment_profile_'),
    'denied'
  )
  const source = connections.get(server.url)
  requireThat(source && source.app.kind !== 'local', 'denied')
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
                b.agent === bot.agent &&
                privateBot(b) &&
                b.investmentSource?.fingerprint === bot.investmentSource?.fingerprint
            )
        const view: ReadGrantPreview['bots'][number] = {
          id: bot.id,
          name: bot.name,
          linked: false,
          orders: false,
          eligible: false
        }
        let link: string | undefined
        let url: string | undefined
        try {
          const home = botHomeFolder(bot)
          const existing = (await readBotToolsFile(home)).servers.find(
            (s) => s.name === server.name
          )
          if (
            existing &&
            'url' in existing &&
            !hasInlineHeaders(existing) &&
            existing.credential?.startsWith('investment_link_') &&
            investmentTools.matches(existing.credential) &&
            connections.get(existing.url)?.app.id === source.app.id
          ) {
            link = existing.credential
            url = existing.url
            const grant = (await readBotToolCredentialsReader(home)).credential(link)
            if (!grant || grant.url !== url) {
              view.issue = 'unavailable'
            } else if (investmentTools.linkedProfile(grant)) {
              view.linked =
                grant.headers.profile === server.credential &&
                investmentTools.acceptsLink(url, server.url)
              view.orders = view.linked && !!connections.get(url)?.orders
              if (!view.linked) {
                view.issue = 'stale'
              }
            } else if (
              source.app.publicFeed &&
              grant.source === 'investment' &&
              !Object.keys(grant.headers).length
            ) {
              view.issue = 'publicFeed'
            }
          }
          if (!live()) {
            view.issue = 'private'
          } else if (existing && !view.linked && !view.issue) {
            view.issue = 'collision'
          }
          view.eligible = !view.issue && !view.orders
        } catch {
          console.warn('[investment] Could not read a bot connection during access review.')
          view.issue = 'unavailable'
        }
        const binding =
          view.eligible && !source.orders && bot.investmentSource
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
          url,
          workspace,
          view: {
            ...view,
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
  const bots = rows.map((r) => r.view)
  const review = key(
    'investment.read',
    server.credential,
    profile.workspaces,
    rows.map((r) => [
      r.bot.createdAt,
      r.bot.agent,
      r.bot.folder,
      r.view,
      r.link,
      r.url,
      r.binding?.fingerprint
    ])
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
      selected.every(
        (r) =>
          (r.view.eligible ||
            (!apply.rotate && apply.reconnect === r.bot.id && r.view.issue === 'stale')) &&
          r.live()
      ) &&
      spaces.every((r) => r.view.eligible && r.live()) &&
      spaces.every((r) => r.workspace && r.binding?.current()),
    'denied'
  )
  const { botToolsHome } = await import('../../runtime/rpc/methods/bots-tools')
  const targets = await Promise.all(
    selected.map(async (row) => {
      requireThat(await eligibleInvestmentBot(row.bot.id), 'INVESTMENT_AUDIENCE')
      const home = await botToolsHome(runtime, row.bot)
      const existing = (await readBotToolsFile(home.folder)).servers.find(
        (s) => s.name === server.name
      )
      requireThat(
        row.link
          ? existing &&
              'url' in existing &&
              existing.credential === row.link &&
              existing.url === row.url
          : !existing,
        'stale'
      )
      const taken = await botToolNameTaken(home, server.name, row.link ? server.name : undefined)
      if (taken) {
        throw taken
      }
      return { row, home }
    })
  )
  requireThat(
    selected.every((r) => r.live()),
    'stale'
  )
  const epochs = [folder, ...targets.map(({ home }) => home.folder)].map((path) => ({
    path,
    epoch: botToolsEpoch(path)
  }))
  try {
    let credential = server.credential
    if (apply.rotate) {
      const saved = (await readBotToolCredentialsReader(folder)).credential(credential)
      requireThat(
        saved &&
          saved.url === server.url &&
          apply.rotate.replace &&
          apply.rotate.id === source.app.id &&
          saved.source === 'investment' &&
          selected.every((r) => r.view.linked) &&
          check(),
        'INVESTMENT_VERIFY'
      )
      const replacement = `investment_profile_${newBotToolCredentialId()}`
      await registerProfile(apply.rotate, undefined, signal, {
        source,
        previous: saved.headers,
        expected: credential,
        credential: replacement
      })
      credential = replacement
    }
    if (spaces.length) {
      const scopes = spaces.map((r) => {
        requireThat(r.workspace, 'denied')
        return r.workspace
      })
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
    }
    for (const { row, home } of targets) {
      requireThat(row.live(), 'denied')
      await addInvestmentApp(
        home,
        {
          provider: 'investment',
          id: source.app.id,
          fields: {},
          replace: !!row.link,
          options: { profileId, orders: false, environment: source.environment }
        },
        true,
        signal,
        { credential, link: row.link, url: row.url, current: row.live }
      )
    }
  } finally {
    if (epochs.some(({ path, epoch }) => botToolsEpoch(path) !== epoch)) {
      runtime.notifyMcpServersChanged()
    }
  }
  return investmentGrants(runtime, store, { profileId }, current, signal)
}
