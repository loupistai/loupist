import { randomUUID } from 'node:crypto'
import { BoundedMap } from '../../shared/collections/bounded-map'
import { dialog } from 'electron'
import { translateMain } from '../i18n/main-i18n'
import {
  McpServerWorkspaceKey,
  mcpServerWorkspaceKeyOf
} from '../../shared/mcp-servers/mcp-servers'
import type { McpServerAddRequest } from '../../shared/rpc-contract/mcp-servers-params'
import { reviewWindow } from './review-window'
import { addMcpServers } from '../mcp-servers/mcp-host-list-add'
import { mcpHostListFolder } from '../mcp-servers/mcp-host-list-folder'
import { blockedUpstream } from '../network/upstream-policy'
import { requireThat } from './contract'
import { lifecycle } from '../core-desktop/lifecycle-coordinator'
import { admitOperation } from './write-barrier'
import type { Access } from './workspace-access'
import type { RpcContext } from '../runtime/rpc/core'
import type { Bot } from '../../shared/bot-types'
import { isBotHome } from '../../shared/bots/bot-homes'
import { savedSourceBinding } from './bot-source'
import { marketReader } from './bot-market-read'
import { privateAudience } from '../runtime/rpc/callers/local-owner-audience'

type ReviewAccess = Pick<Access, 'workspace' | 'cwd' | 'current'>
export async function botMcpReviewAccess(
  ctx: RpcContext,
  bot: Bot,
  workspace: string,
  attached: () => boolean
): Promise<ReviewAccess> {
  const { runtime, orchestrationCaller: caller } = ctx
  const source = bot.investmentSource
  requireThat(
    caller &&
      caller.kind !== 'peer' &&
      (workspace === caller.workspaceId || workspace === source?.workspace),
    'denied'
  )
  const reader = await marketReader(
    ctx,
    source ? { action: 'source-update', selector: 'id:@source' } : { action: 'source-list' }
  )
  requireThat(reader && 'bot' in reader && reader.bot.id === bot.id && reader.direct, 'denied')
  // The owner can review after the requesting turn ends. Keep the original audience and binding.
  const current = () => attached() && privateAudience(runtime, bot, caller.sessionId)
  if (source) {
    const binding = await savedSourceBinding(runtime, bot)
    requireThat(binding && reader.current() && current(), 'denied')
    return {
      workspace: binding.workspace,
      cwd: binding.directory,
      current: () => current() && binding.current()
    }
  }
  const home = () => runtime.requireStore().getFolderWorkspace?.(bot.folderWorkspaceId)
  const folder = home()
  requireThat(folder && reader.current() && current(), 'denied')
  return {
    workspace: caller.workspaceId,
    cwd: folder.folderPath,
    current: () => {
      const live = home()
      return (
        !!live &&
        isBotHome(live, bot) &&
        !live.isArchived &&
        !live.connectionId &&
        live.folderPath === folder.folderPath &&
        live.createdAt === folder.createdAt &&
        current()
      )
    }
  }
}

const reviews = new BoundedMap<
  string,
  {
    request: McpServerAddRequest
    access: ReviewAccess
    lifetime: AbortSignal
    folder: string
    expires: number
  }
>({ maxEntries: 32 })
let pending = false
lifecycle.register({
  inspect: () => (pending ? [{ severity: 'hard-safety', code: 'mcp-review' }] : [])
})

export function addWorkspaceMcpServer(...args: Parameters<typeof reviewAndAdd>) {
  return admitOperation(() => reviewAndAdd(...args))
}

async function reviewAndAdd(
  request: McpServerAddRequest,
  access: ReviewAccess,
  lifetime: AbortSignal,
  folder = mcpHostListFolder(),
  deferredLifetime = lifetime,
  resume?: () => boolean,
  sender?: Electron.WebContents
) {
  const { workspaceId } = request
  const server =
    'url' in request.server
      ? { name: request.server.name, url: new URL(request.server.url).href }
      : {
          name: request.server.name,
          command: request.server.command,
          args: [...request.server.args]
        }
  const key = McpServerWorkspaceKey.parse(mcpServerWorkspaceKeyOf(workspaceId))
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(120_000)])
  const check = () => {
    signal.throwIfAborted()
    requireThat(
      workspaceId === access.workspace && access.current(),
      'Workspace no longer available.'
    )
  }
  const remote = server.url !== undefined
  if (remote) {
    requireThat(!blockedUpstream(server.url), 'This MCP address is blocked in Loupist.')
  }
  check()
  const window = reviewWindow(sender)
  if (!window || pending) {
    requireThat(!resume, 'Review this server in the active Loupist window.')
    const id = randomUUID()
    reviews.set(id, {
      request: structuredClone(request),
      access,
      folder,
      lifetime: deferredLifetime,
      expires: Date.now() + 10 * 60_000
    })
    return { status: 'approval_required' as const, workspaceId, link: `loupist:mcp-review/${id}` }
  }
  const scope = key.startsWith('folder:')
    ? translateMain('settings.mcpServers.review.folder', 'This folder workspace')
    : translateMain('settings.mcpServers.review.repo', 'All worktrees of this repository')
  const target = remote ? server.url : JSON.stringify([server.command, ...server.args])
  const warning = remote
    ? translateMain('settings.mcpServers.review.url', 'Agents can send data to this address.')
    : translateMain(
        'settings.mcpServers.review.command',
        'Agents can run this command with your permissions without asking again.'
      )
  const detail = [warning, target, '', scope, JSON.stringify(access.cwd)].join('\n')
  requireThat(
    detail.length <= 1600 && !/[\p{Cf}\p{Zl}\p{Zp}]/u.test(detail),
    'This request is too long or contains hidden characters. Ask the user to review it in Loupist Settings.'
  )
  lifecycle.assertOpen()
  requireThat(!resume || resume(), 'denied')
  pending = true
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message: translateMain('settings.mcpServers.review.title', 'Add MCP server “{{name}}”?', {
        name: server.name
      }),
      detail,
      buttons: [
        translateMain('common.cancel', 'Cancel'),
        translateMain('settings.mcpServers.addServer', 'Add a server')
      ],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
      signal
    })
    requireThat(response === 1, 'MCP server addition cancelled.')
    requireThat(!window.isDestroyed(), 'Desktop window changed.')
    check()
    const [{ id, name, transport }] = await addMcpServers(
      [server],
      {
        nameGiven: true,
        workspaces: { later: false, on: [key], off: [] },
        signal,
        beforeWrite: check
      },
      folder
    )
    return { id, name, transport, workspaceId }
  } finally {
    pending = false
  }
}

export async function resumeWorkspaceMcpReview(
  id: string,
  workspace: string,
  trusted: () => boolean,
  sender?: Electron.WebContents
) {
  const review = reviews.peek(id)
  requireThat(
    review && review.request.workspaceId === workspace && trusted() && Date.now() < review.expires,
    'denied'
  )
  const { request, access, lifetime, folder } = review
  return admitOperation(() =>
    reviewAndAdd(
      request,
      { ...access, current: () => trusted() && access.current() },
      lifetime,
      folder,
      lifetime,
      () => {
        if (reviews.peek(id) !== review || Date.now() >= review.expires) {
          return false
        }
        reviews.delete(id)
        return true
      },
      sender
    )
  )
}
