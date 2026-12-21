import {
  readInjectedBotToken,
  REMOTE_RUNTIME_SELECTOR_ENV_KEYS
} from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import type { McpServer } from '../../shared/mcp-servers/mcp-servers'
import { McpServerRequestAdd } from '../../shared/rpc-contract/mcp-servers-params'
import {
  getPresentNonBlankRepeatedStringFlag,
  getPresentStringFlag,
  getRequiredStringFlag
} from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { rejectRemoteSelectionFlags } from '../dispatch/remote-selection-flag-rejection'
import { printResult } from '../output/command-result-output'
import { isLaunchedByAnotherRuntime } from '../runtime/connection/runtime-source-fence'
import { RuntimeClientError } from '../runtime/connection/types'
import { mcpCallerWorkspace } from './mcp-caller-workspace'

type AddedServer = Pick<McpServer, 'id' | 'name' | 'transport'> & { workspaceId: string }

export const MCP_ADD_HANDLERS: Record<string, CommandHandler> = {
  'mcp add': async ({ client, cwd, flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`loupist mcp add`. Run it in the local workspace.')
    if (
      client.isRemote ||
      process.env.ORCA_CLI_CWD ||
      REMOTE_RUNTIME_SELECTOR_ENV_KEYS.some((key) => process.env[key]?.trim()) ||
      isLaunchedByAnotherRuntime(process.env, client.userDataPath) ||
      readInjectedBotToken()
    ) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Run `loupist mcp add` from a local Loupist workspace chat or terminal.'
      )
    }
    const name = getRequiredStringFlag(flags, 'name')
    const command = getPresentStringFlag(flags, 'command')
    const url = getPresentStringFlag(flags, 'url')
    const args = getPresentNonBlankRepeatedStringFlag(flags, 'arg')
    if (Boolean(command) === Boolean(url) || (url && args.length > 0)) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Specify either --command with optional --arg values or --url alone.'
      )
    }
    const workspaceId = await mcpCallerWorkspace(client, cwd, {
      workspace: undefined,
      outside: false
    })
    if (!workspaceId) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Run this command inside one Loupist workspace.'
      )
    }
    const request = McpServerRequestAdd.safeParse({
      workspaceId,
      server: command ? { name, command, args } : { name, url }
    })
    if (!request.success) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Check the server name, executable and arguments. HTTP(S) URLs must omit credentials, query strings and fragments.'
      )
    }
    const response = await client.call<
      AddedServer | { status: 'approval_required'; workspaceId: string; link: string }
    >('mcpServers.requestAdd', request.data, {
      timeoutMs: 130_000
    })
    if ('link' in response.result) {
      const { link } = response.result
      printResult(
        response,
        json,
        () =>
          `Review the MCP server in Loupist within 10 minutes: [Review](${link}). Nothing has been added yet.`
      )
      return
    }
    const { id, name: added, transport, workspaceId: scope } = response.result
    printResult(
      { ...response, result: { id, name: added, transport, workspaceId: scope } },
      json,
      () => `Added MCP server ${added} (${transport}).`
    )
  }
}
