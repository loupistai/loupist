import { investmentProblems } from '../../shared/loupist/investment-problems'
import type { BotOwnTool, BotToolProblem, BotTools } from '../../shared/bot-tools'
import { formatAgentTypeLabel } from '../../shared/agent-status/presentation/agent-type-label'

const INHERITED_CONFIG_AGENTS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'opencode',
  'opencode2',
  'gemini',
  'copilot',
  'pi',
  'grok',
  'cursor',
  'droid',
  'amp',
  'antigravity'
])

const problemText = (problem: BotToolProblem): string =>
  problem.kind === 'sign-in'
    ? 'needs sign-in: `loupist bot tools connect <name>`'
    : problem.kind === 'unconfirmed'
      ? 'native connection not confirmed'
      : `won't start${problem.detail ? `: ${problem.detail}` : ''}`

// Bots name their agent as the product does.
export const botAgentName = (agent: BotTools['agent']): string =>
  agent === 'claude' ? 'Claude Code' : formatAgentTypeLabel(agent)

export function formatBotTools(
  tools: BotTools,
  problems: Readonly<Record<string, BotToolProblem>> = {}
): string {
  const own = tools.own.map((tool: BotOwnTool) => {
    if (tool.managed?.provider === 'investment' && tool.keyMissing) {
      return `${tool.name}  missing connection or bot link (Reconnect in Bot → Connectors)`
    }
    const problem = problems[tool.name]
    if (tool.managed?.provider === 'investment') {
      const detail =
        problem?.detail && Object.values(investmentProblems).includes(problem.detail)
          ? problem.detail
          : problem && problemText({ kind: problem.kind })
      return `${tool.name}  ${detail || 'Investment connector'}`
    }
    return `${tool.name}  ${tool.detail}${problem ? `  (${problemText(problem)})` : ''}`
  })
  // Show the inherited line whenever Orca reads it.
  const showInherited = tools.inherited.length > 0 || INHERITED_CONFIG_AGENTS.has(tools.agent)
  return [
    ...(own.length > 0 ? own : ['No tools of its own yet.']),
    ...(showInherited
      ? [
          `${tools.inherited.length} more from your ${botAgentName(tools.agent)}${
            tools.inherited.length > 0
              ? `: ${tools.inherited.map((tool) => tool.name).join(', ')}`
              : ''
          }`
        ]
      : []),
    // Undefined is an older host that doesn't report the switch.
    ...(tools.hostMcpServers === false
      ? [
          "Your MCP servers: off. Host MCP servers reach this bot only when it's on (Bot settings › Tools)."
        ]
      : [])
  ].join('\n')
}
