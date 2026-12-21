import { withMcpAgentProblems } from '../../../mcp-servers/mcp-agent-problems'
import { readMcpHostList } from '../../../mcp-servers/mcp-host-list'

export async function sessionMcpServerList() {
  return withMcpAgentProblems(await readMcpHostList())
}
