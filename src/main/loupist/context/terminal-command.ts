import {
  TUI_AGENT_CONFIG,
  getTuiAgentDetectCommands
} from '../../../shared/agent-launch/catalog/tui-agent-config'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import {
  isAgentExecutableToken,
  unwrapAgentCommandSlice,
  withArgsAfterAgentExecutable,
  withArgsBeforeAgentTerminator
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
import { agentArgTerminatorIndex } from '../../../shared/agent-session/options/launch/agent-session-option-agent-args'
import { resolveAgentCommandCwd } from '../../mcp-servers/terminal/terminal-mcp-delivery'
import { hasControlByte } from '../../../shared/shell/launch/startup-command-submission'

function unwrapOmp(command: string, shell: AgentStartupShell, recorded: string) {
  const draft = (base: string) => withOmpDraftCleanup(withFreshOmpLaunch(base, shell), shell)
  if (command === draft(recorded)) {
    return { inner: recorded, wrap: draft }
  }
  const [before, after] = withOmpDraftCleanup('\0', shell).split('\0')
  if (command.startsWith(before) && command.includes(after)) {
    const body = command.slice(before.length, command.indexOf(after, before.length))
    const parsed = shell === 'posix' ? tokenizeStartupCommand(`'${body}'`, shell) : null
    const guarded = parsed?.ok ? parsed.tokens[0] : body
    if (
      guarded &&
      isFreshOmpLaunchCommand(guarded) &&
      withOmpDraftCleanup(guarded, shell) === command
    ) {
      const base = unwrapOmpGuard(guarded, shell)
      if (base && draft(base.inner) === command) {
        return { inner: base.inner, wrap: draft }
      }
    }
  }
  return unwrapOmpGuard(command, shell)
}

function unwrapOmpGuard(command: string, shell: AgentStartupShell) {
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
  const args = tokens.slice(
    1,
    agentArgTerminatorIndex(agent === 'claude-agent-teams' ? 'claude' : agent, tokens, 1)
  )
  return args.some(
    (arg, index) =>
      /^(?:--(?:append-)?system-prompt(?:-file|-override|-template)?|--rules|--print|--single|--prompt-file|--prompt-json|--remote|--cloud|--server|--read-only|--help|--version)(?:=|$)/.test(
        arg
      ) ||
      (agent !== 'codex' && arg === '-p') ||
      (agent === 'copilot' && /^--prompt(?:=|$)/.test(arg)) ||
      (agent === 'mimo-code' && /^(?:app-server|logout|ppt|update|help)$/.test(arg)) ||
      (agent === 'aider' && /^(?:--message(?:-file)?|-m|--apply|--exit)(?:=|$)/.test(arg)) ||
      (agent === 'codex' &&
        (/(?:^|-c=?|--config=)\s*(?:profiles\.[^.]+\.)?(?:developer_instructions|model_instructions_file|base_instructions)\s*=/.test(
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
  recorded: string,
  cwd?: string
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
  const slice = unwrapAgentCommandSlice(inner, shell)
  const { start, end } = slice
  const directory = resolveAgentCommandCwd(slice, cwd)
  const parsed = tokenizeStartupCommand(inner.slice(start, end), shell)
  if (!parsed.ok || !directory.ok) {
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
  const splice = (args: string[]) => {
    const quoted = args.map((arg) => ` ${quoteStartupArg(arg, shell)}`).join('')
    if (agent === 'claude' || agent === 'claude-agent-teams') {
      return withArgsBeforeAgentTerminator(
        inner,
        shell,
        () => head,
        quoted,
        'claude',
        teams ? 'claude-teams' : undefined
      )
    }
    const subcommand =
      agent === 'omp' && parsed.tokens[head + 1] === 'launch' ? 'launch' : undefined
    return withArgsAfterAgentExecutable(inner, shell, () => head, quoted, subcommand)
  }
  if (splice([]) === null) {
    return null
  }
  return {
    cwd: directory.cwd,
    command: inner.slice(start, end),
    replaceCommand: (value: string) => wrap(inner.slice(0, start) + value + inner.slice(end)),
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
