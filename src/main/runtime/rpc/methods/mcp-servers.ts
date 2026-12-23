// mcpServers.*: the host's own MCP server list, for any of the user's clients. Every change tells
// the other clients to re-read.
import { addManagedProfile } from '../../../bots/bot-tool-extensions'
import { runWorkspaceRequest } from '../../../loupist/rpc'
import { editFromSettings, onHost } from './mcp-server-host'
import { sessionMcpServerList } from './mcp-server-list'
import type { McpServer } from '../../../../shared/mcp-servers/mcp-servers'
import { join } from 'node:path'
import {
  McpServerAdd,
  McpServerRequestAdd,
  McpServerAgentFilesAllow,
  McpServerConnect,
  McpServerDiscover,
  McpServerImport,
  McpServerMove,
  McpServerProblems,
  McpServerProblemsCancel,
  McpServerSessions,
  McpServerSetAgentEnabled,
  McpServerSetSharedProcess,
  McpServerSetWorkspaces,
  McpServerTarget,
  McpServerUpdate,
  McpServersList
} from '../../../../shared/rpc-contract/mcp-servers-params'
import { botToolProblems } from '../../../bots/bot-tools-host'
import { listProjectBoundBotHomeKeys } from '../../../bots/bot-project-session-context'
import { botToolsEpoch } from '../../../bots/bot-tools-revision'
import {
  cancelHostListHealthChecks,
  joinHostListHealthCheck
} from '../../../mcp-servers/mcp-host-list-health-checks'
import { resolveBotToolInput } from '../../../bots/bot-tool-details'
import { MCP_HOST_LIST_RELAY_OWNER } from '../../../bots/tool-relay/bot-tool-relay'
import {
  setMcpAgentFileAllowed,
  mcpServerDetails,
  removeMcpServer,
  setMcpServerAgentEnabled,
  setMcpServerSharedProcess,
  setMcpServerWorkspaces,
  updateMcpServer
} from '../../../mcp-servers/mcp-host-list'
import { mcpServerProblemTargets } from '../../../mcp-servers/mcp-host-list-launch'
import { addMcpServers } from '../../../mcp-servers/mcp-host-list-add'
import { mcpHostListFolder } from '../../../mcp-servers/mcp-host-list-folder'
import { mcpServerConnection } from '../../../mcp-servers/mcp-server-connection'
import { defineMethod, InvalidArgumentError, notShared } from '../core'
import { MCP_STALE_SESSIONS_METHOD } from './mcp-stale-sessions'
import { toolsHomeFor } from './bots-tools'
import { problemsClient } from './problems-client'
import { mcpServersOfPaste } from '../../../mcp-servers/mcp-server-paste'
import {
  agentMcpImportHost,
  copyAgentMcpServer,
  importAgentMcpServer,
  listAgentMcpServers,
  moveAgentMcpServer
} from './mcp-servers-import'

export const changed = (server: McpServer) => ({ server })

export const MCP_SERVER_METHODS = [
  defineMethod({
    name: 'mcpServers.list',
    ...notShared('workspace'),
    params: McpServersList,
    handler: (_params, context) =>
      onHost(context, async () => {
        const list = await sessionMcpServerList()
        const projectBoundBotHomeKeys = listProjectBoundBotHomeKeys(context.runtime)
        return projectBoundBotHomeKeys.length > 0 ? { ...list, projectBoundBotHomeKeys } : list
      })
  }),
  defineMethod({
    name: 'mcpServers.requestAdd',
    ...notShared('workspace'),
    params: McpServerRequestAdd,
    handler: (params, context) =>
      onHost(context, () => runWorkspaceRequest(params, context), 'written')
  }),
  defineMethod({
    name: 'mcpServers.add',
    ...notShared('workspace'),
    params: McpServerAdd,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () => {
          if ('managedApp' in params) {
            if (
              params.managedApp.provider === 'investment' &&
              params.managedApp.options.orders === true &&
              context.caller?.kind !== 'desktop'
            ) {
              throw new InvalidArgumentError(
                'Enable orders in Loupist Settings on the computer running this connection.'
              )
            }
            const server = await addManagedProfile(
              params.managedApp,
              params.workspaces,
              context.signal
            )
            return { server, servers: [server] }
          }
          const given =
            'config' in params
              ? [resolveBotToolInput(params.config)]
              : mcpServersOfPaste(params.source, params.name)
          // A name the user gave is refused when taken; a paste's own names move to a free one.
          const nameGiven = 'config' in params || (params.name !== undefined && given.length === 1)
          const servers = await addMcpServers(given, {
            nameGiven,
            signal: context.signal,
            workspaces: params.workspaces
          })
          return { ...changed(servers[0]), servers }
        },
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.details',
    ...notShared('workspace'),
    params: McpServerTarget,
    handler: (params, context) => onHost(context, () => mcpServerDetails(params.id))
  }),
  defineMethod({
    name: 'mcpServers.update',
    ...notShared('workspace'),
    params: McpServerUpdate,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () =>
          changed(
            await updateMcpServer(params.id, params.version, params.config, {
              signal: context.signal
            })
          ),
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.remove',
    ...notShared('workspace'),
    params: McpServerTarget,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () => {
          await removeMcpServer(params.id)
          return { removed: params.id }
        },
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.problems',
    ...notShared('workspace'),
    params: McpServerProblems,
    handler: (params, context) =>
      onHost(context, async () => {
        const agent = params.agent ?? 'claude'
        const remote = params.scope === 'remote'
        const folder = mcpHostListFolder()
        // A chat's tray checks only its own servers, so it starts none it doesn't list.
        const only = params.ids ? new Set(params.ids) : null
        // The bots' check, run by that agent's CLI over the host's list: one per agent, scope and list
        // write (epoch) at a time, so a request after an edit never joins a check of the old list. Read
        // without waiting, so the request joins before a cancel sent right after it can arrive.
        // Ids come from the checked run's own read, so a request that joins it gets that run's.
        const problems = await joinHostListHealthCheck(
          `${agent}\0${remote ? 'remote' : 'all'}\0${only ? [...only].sort().join(',') : '*'}\0${botToolsEpoch(folder)}`,
          problemsClient(context, params.requestId),
          context.signal,
          async (signal) => {
            const { ids, names } = await mcpServerProblemTargets(agent, only, folder)
            const home = await toolsHomeFor(context.runtime, agent, {
              botId: MCP_HOST_LIST_RELAY_OWNER,
              folder,
              signInFolder: join(folder, '.orca', 'sign-in'),
              otherBotFolders: []
            })
            const byName = await botToolProblems(home, { remote, signal, only: names })
            return Object.fromEntries(
              Object.entries(byName).flatMap(([name, problem]) => {
                const id = ids.get(name)
                return id ? [[id, problem] as const] : []
              })
            )
          }
        )
        return { problems }
      })
  }),
  defineMethod({
    // The asking window let go; the check's CLI and servers close once no other client waits on it.
    name: 'mcpServers.cancelProblems',
    ...notShared('workspace'),
    params: McpServerProblemsCancel,
    handler: (params, context) =>
      onHost(context, async () => {
        cancelHostListHealthChecks(problemsClient(context, params.requestId))
        return { cancelled: true }
      })
  }),
  defineMethod({
    name: 'mcpServers.setAgentEnabled',
    ...notShared('workspace'),
    params: McpServerSetAgentEnabled,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () =>
          changed(await setMcpServerAgentEnabled(params.id, params.agent, params.enabled)),
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.setWorkspaces',
    ...notShared('workspace'),
    params: McpServerSetWorkspaces,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () =>
          changed(
            await setMcpServerWorkspaces(params.id, params.workspaces, { base: params.base })
          ),
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.setSharedProcess',
    ...notShared('workspace'),
    params: McpServerSetSharedProcess,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () => changed(await setMcpServerSharedProcess(params.id, params.enabled)),
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.discover',
    ...notShared('workspace'),
    params: McpServerDiscover,
    handler: (_params, context) =>
      onHost(context, async () => ({
        servers: await listAgentMcpServers(agentMcpImportHost(context.runtime))
      }))
  }),
  defineMethod({
    name: 'mcpServers.move',
    ...notShared('workspace'),
    params: McpServerMove,
    handler: (params, context) =>
      editFromSettings(
        context,
        () => importAgentMcpServer(context, params, moveAgentMcpServer),
        true
      )
  }),
  defineMethod({
    name: 'mcpServers.copy',
    ...notShared('workspace'),
    params: McpServerImport,
    handler: (params, context) =>
      editFromSettings(
        context,
        () => importAgentMcpServer(context, params, copyAgentMcpServer),
        'written'
      )
  }),
  defineMethod({
    name: 'mcpServers.agentFiles.allow',
    ...notShared('workspace'),
    params: McpServerAgentFilesAllow,
    handler: (params, context) =>
      editFromSettings(
        context,
        async () => ({ agentFiles: await setMcpAgentFileAllowed(params.agent, params.allowed) }),
        'written'
      )
  }),
  defineMethod({
    // `orca mcp connect` in Grok's, Cursor's and Droid's own MCP files. The answer carries the
    // relay token or a command's secret env, so this host's own CLI is the only caller it serves.
    name: 'mcpServers.connect',
    ...notShared('workspace'),
    params: McpServerConnect,
    handler: (params, context) =>
      onHost(context, () =>
        mcpServerConnection(context.runtime, {
          ...params,
          ...(context.pairedDeviceId !== undefined
            ? { pairedDeviceId: context.pairedDeviceId }
            : {})
        })
      )
  }),
  MCP_STALE_SESSIONS_METHOD,
  defineMethod({
    name: 'mcpServers.sessions.restart',
    requires: ['unshownPlacement'],
    ...notShared('workspace'),
    params: McpServerSessions,
    handler: (_params, context) => onHost(context, () => context.runtime.restartMcpStaleTerminals())
  })
]
