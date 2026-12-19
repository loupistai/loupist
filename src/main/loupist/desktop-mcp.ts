import { dialog } from 'electron'
import { translateMain } from '../i18n/main-i18n'
import {
  McpServerWorkspaceKey,
  mcpServerWorkspaceKeyOf
} from '../../shared/mcp-servers/mcp-servers'
import type { McpServerAddRequest } from '../../shared/rpc-contract/mcp-servers-params'
import { mainWindow } from '../window/app-window-registry'
import { requireMacLocalTools } from '../mcp-servers/mac-local-tools'
import { addMcpServers } from '../mcp-servers/mcp-host-list-add'
import { mcpHostListFolder } from '../mcp-servers/mcp-host-list-folder'
import { blockedUpstream } from '../network/upstream-policy'
import { macLocalQa } from '../startup/mac-local-build'
import { requireThat } from './contract'
import { admitWork, onRestartCheck } from './updates/drain'
import type { Access } from './workspace-access'

let pending = false
onRestartCheck(() => pending)

export function addWorkspaceMcpServer(...args: Parameters<typeof reviewAndAdd>) {
  return admitWork(() => reviewAndAdd(...args))
}

async function reviewAndAdd(
  request: McpServerAddRequest,
  access: Pick<Access, 'workspace' | 'cwd' | 'current'>,
  lifetime: AbortSignal,
  folder = mcpHostListFolder()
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
  if (macLocalQa) {
    await requireMacLocalTools([server])
  }
  const remote = server.url !== undefined
  if (remote) {
    requireThat(!blockedUpstream(server.url), 'This MCP address is blocked in Loupist.')
  }
  check()
  const window = mainWindow()
  requireThat(
    window &&
      !window.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized() &&
      window.isFocused(),
    'Focus the Loupist desktop window and retry to review the MCP server.'
  )
  requireThat(!pending, 'Another MCP server is awaiting desktop approval.')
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
    requireThat(!window.isDestroyed() && mainWindow() === window, 'Desktop window changed.')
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
