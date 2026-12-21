import {
  TUI_AGENT_CONFIG,
  getTuiAgentDetectCommands
} from '../../../shared/agent-launch/catalog/tui-agent-config'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import {
  isAgentExecutableToken,
  unwrapAgentCommandSlice,
  withArgsAfterAgentExecutable
} from '../../../shared/agent-launch/startup/agent-executable-args'
import { unwrapCodexStartupImageCommand } from '../../../shared/agent-launch/startup/codex-startup-image-command'
import {
  isFreshOmpLaunchCommand,
  withFreshOmpLaunch
} from '../../../shared/agent-launch/startup/omp-fresh-launch'
import { withOmpDraftCleanup } from '../../../shared/agent-launch/startup/omp-draft-launch'
import { startupProgramTokenIndex } from '../../../shared/agent-launch/startup/powershell-call-operator'
import {
  quoteStartupArg,
  tokenizeStartupCommand,
  type AgentStartupShell
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { hasControlByte } from '../../../shared/shell/launch/startup-command-submission'

function unwrapOmp(command: string, shell: AgentStartupShell, recorded: string) {
  const draft = (base: string) => withOmpDraftCleanup(withFreshOmpLaunch(base, shell), shell)
  if (command === draft(recorded)) {
    return { inner: recorded, wrap: draft }
  }
  // Match only our own guard, leaving its config variable and the prompt suffix untouched.
  const [guard, tail] = withFreshOmpLaunch('omp', shell, '\0').split('\0')
  const start = guard.indexOf('omp --config ')
  const config = guard.slice(start + 'omp'.length)
  const end = command.indexOf(config, start)
  const base = command.slice(start, end)
  const suffix = command.slice(end + config.length, command.length - tail.length)
  const wrap = (next: string) => withFreshOmpLaunch(next, shell, suffix)
  return end > start && wrap(base) === command ? { inner: base, wrap } : null
}

function excluded(agent: TuiAgent, tokens: string[]): boolean {
  const end = tokens.indexOf('--')
  const args = tokens.slice(1, end === -1 ? undefined : end)
  return args.some(
    (arg, index) =>
      /^(?:--(?:append-)?system-prompt(?:-file|-override|-template)?|--rules|--print|--single|--prompt-file|--prompt-json|--remote|--cloud|--server|--read-only|--help|--version)(?:=|$)/.test(
        arg
      ) ||
      (agent !== 'codex' && arg === '-p') ||
      (agent === 'aider' && /^(?:--message(?:-file)?|-m|--apply|--exit)(?:=|$)/.test(arg)) ||
      (agent === 'codex' &&
        (/(?:^|-c=?|--config=)\s*(?:developer_instructions|model_instructions_file|base_instructions)\s*=/.test(
          arg
        ) ||
          /(?:^|-c=?|--config=)\s*sandbox_mode\s*=\s*['"]?read-only/.test(arg) ||
          /^(?:e|exec|exec-server|app-server|review|sandbox|debug|login|mcp|--sandbox=read-only|-s=?read-only)$/.test(
            arg
          ) ||
          (arg === 'read-only' && ['--sandbox', '-s'].includes(args[index - 1])))) ||
      (index === 0 &&
        ['run', 'exec', 'agent', 'acp', 'serve', 'attach', 'login', 'mcp'].includes(arg))
  )
}

/** Splice only a standalone provider call. The resume recipe never sees launch-only arguments. */
export function terminalInvocation(
  agent: TuiAgent,
  command: string,
  shell: AgentStartupShell,
  recorded: string
) {
  const codex = agent === 'codex' ? unwrapCodexStartupImageCommand(command) : command
  const wrapped =
    agent === 'omp' && isFreshOmpLaunchCommand(command)
      ? unwrapOmp(command, shell, recorded)
      : { inner: codex, wrap: (next: string) => command.replace(codex, () => next) }
  if (!wrapped) {
    return null
  }
  const { inner, wrap } = wrapped
  const { start, end, unsafeSetupDir } = unwrapAgentCommandSlice(inner, shell)
  const parsed = tokenizeStartupCommand(inner.slice(start, end), shell)
  if (!parsed.ok || unsafeSetupDir) {
    return null
  }
  const head = startupProgramTokenIndex(parsed.tokens, shell)
  const program = parsed.tokens[head]
  const teams = agent === 'claude-agent-teams' && !isAgentExecutableToken(program ?? '', ['claude'])
  const names =
    teams || agent !== 'claude-agent-teams'
      ? getTuiAgentDetectCommands(TUI_AGENT_CONFIG[agent])
      : ['claude']
  if (
    !program ||
    !isAgentExecutableToken(program, names) ||
    parsed.spans[head].shellExpands ||
    excluded(agent, parsed.tokens.slice(head + Number(teams)))
  ) {
    return null
  }
  const splice = (args: string[]) =>
    withArgsAfterAgentExecutable(
      inner,
      shell,
      () => head,
      args.map((arg) => ` ${quoteStartupArg(arg, shell)}`).join(''),
      teams
        ? 'claude-teams'
        : agent === 'omp' && parsed.tokens[head + 1] === 'launch'
          ? 'launch'
          : undefined
    )
  if (splice([]) === null) {
    return null
  }
  return {
    executable: teams ? 'claude' : program,
    tokens: parsed.tokens,
    withArgs: (...args: string[]) => {
      if (args.some(hasControlByte)) {
        return null
      }
      const result = splice(args)
      if (!result) {
        return null
      }
      const line = wrap(result)
      return shell !== 'posix' && line.length > (shell === 'cmd' ? 8191 : 24000) ? null : line
    }
  }
}
