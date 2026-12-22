import {
  overlayEnvironmentVariables,
  readEnvironmentVariable
} from '../../../shared/shell/launch/environment-overlay'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import type { AgentStartupShell } from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV } from '../../../shared/agent-launch/startup/setup-agent-sequencing'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../shared/workspace/identity/floating-workspace-id'
import { isPersonWorkspaceKey } from '../../../shared/workspace/identity/person-workspace-key'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { claudeLaunchConfigDir } from '../../mcp-servers/terminal/terminal-mcp-claude-adapters'
import { isClaudeSideloadingRefused } from '../../claude/configuration/claude-sideload-policy'
import { terminalMcpCliSupports } from '../../mcp-servers/terminal/terminal-mcp-cli-support'
import { effectiveLaunchEnv } from '../../mcp-servers/terminal/terminal-mcp-delivery'
import { openCodeContext } from './terminal-opencode'
import { prepareBundledLoupistSkills } from './bundled-skills-delivery'
import { readSessionKnowledgePolicy, terminalWorkspaceReader } from './chat-knowledge-settings'
import {
  loupistBotInstructions,
  loupistTerminalPointer,
  loupistWorkspaceInstructions
} from './session-instructions'
import { terminalInvocation } from './terminal-command'
import { configuredCodexInstructions, terminalContextFolder } from './terminal-files'

export type TerminalWorkspaceReader = (workspaceId: string) => Promise<{
  bot: boolean
  current: () => boolean
  readRules?: () => Promise<string | undefined>
} | null>

/** A PTY has no native chat identity. Only the local desktop can admit its workspace. */
async function terminalKnowledgePolicy(workspaceId: string) {
  const port = terminalWorkspaceReader()
  const workspace = await port?.(workspaceId)
  const current = () => port === terminalWorkspaceReader() && workspace?.current() === true
  if (!workspace || !current()) {
    return null
  }
  const policy = await readSessionKnowledgePolicy(
    workspaceId,
    undefined,
    !workspace.bot,
    workspace.readRules
  )
  return current() ? { ...policy, bot: workspace.bot, current } : null
}

// Providers without a verified instruction channel launch unchanged.
const routes = {
  claude: 'claude',
  'claude-agent-teams': 'claude',
  codex: 'codex',
  grok: 'grok',
  omp: 'append',
  pi: 'append',
  aug: 'append',
  aider: 'read',
  'minimax-code': 'file',
  droid: 'file',
  codebuddy: 'inline',
  openclaude: 'inline',
  opencode: 'OPENCODE_CONFIG_CONTENT',
  opencode2: 'OPENCODE_CONFIG_CONTENT',
  kilo: 'KILO_CONFIG_CONTENT',
  'mimo-code': 'MIMOCODE_CONFIG_CONTENT',
  copilot: 'copilot'
} as const satisfies Partial<Record<TuiAgent, string>>

type Route = (typeof routes)[keyof typeof routes]

export function terminalContextRoute(agent: TuiAgent): Route | undefined {
  const supported: Partial<Record<TuiAgent, Route>> = routes
  return Object.hasOwn(supported, agent) ? supported[agent] : undefined
}

type Launch = {
  agent: TuiAgent
  command: string
  recorded: string
  workspaceId: string
  pane: string
  shell: AgentStartupShell
  env: Record<string, string>
  envToDelete?: readonly string[]
  cwd?: string
  daemon?: boolean
  codexHome?: string | null
}

type Supports = (
  executable: string,
  flag: string,
  env: Record<string, string>,
  cwd?: string
) => Promise<boolean>
const supported: Supports = async (executable, help, env, cwd) =>
  (await terminalMcpCliSupports(executable, { help }, env, cwd)) === 'supported'

async function prepare(
  route: Route,
  launch: Launch,
  invocation: NonNullable<ReturnType<typeof terminalInvocation>>,
  policy: NonNullable<Awaited<ReturnType<typeof terminalKnowledgePolicy>>>,
  files: Awaited<ReturnType<typeof terminalContextFolder>>,
  supports: Supports
): Promise<{ command: string; env?: Record<string, string> } | null> {
  const { bot, enabled, hasContent, rules } = policy
  const text = bot
    ? loupistBotInstructions({ knowledgeEnabled: enabled })
    : loupistWorkspaceInstructions({
        knowledgeEnabled: enabled,
        hasKnowledgeContent: hasContent,
        rules
      })
  const { command } = launch
  const { cwd } = invocation
  const env = effectiveLaunchEnv(launch)
  const { executable, tokens, withArgs } = invocation
  const takes = (flag: string) => supports(executable, flag, env, cwd)
  const skills = ['codex', 'grok', 'file', 'inline', 'read'].includes(route)
    ? null
    : await prepareBundledLoupistSkills({ knowledgeEnabled: enabled })
  const cli = (...args: string[]) => {
    const amended = withArgs(...args)
    return amended ? { command: amended } : null
  }
  const pointer = async () => loupistTerminalPointer(await files.write(text), bot, enabled)
  switch (route) {
    case 'claude': {
      const configDir = await claudeLaunchConfigDir(launch)
      if (!configDir || (await isClaudeSideloadingRefused({ env, configDir }))) {
        return null
      }
      const snapshot =
        !tokens.some((arg) => /^--system-prompt-snapshot(?:=|$)/.test(arg)) &&
        (await takes('--system-prompt-snapshot'))
          ? ['--system-prompt-snapshot', 'off']
          : []
      const plugin =
        skills &&
        !tokens.includes('--disable-slash-commands') &&
        !tokens.includes('--bare') &&
        (await takes('--plugin-dir'))
          ? ['--plugin-dir', skills.pluginDir]
          : []
      if (
        (await takes('--append-system-prompt[-file]')) ||
        (await takes('--append-system-prompt-file'))
      ) {
        return cli(...snapshot, ...plugin, '--append-system-prompt-file', await files.write(text))
      }
      return (await takes('--append-system-prompt'))
        ? cli(...snapshot, ...plugin, '--append-system-prompt', await pointer())
        : null
    }
    case 'codex':
      // Codex accepts a non-TOML value as a literal string, including Windows backslashes.
      return (await configuredCodexInstructions(env, tokens, cwd, launch.codexHome))
        ? null
        : cli('-c', `developer_instructions=${await pointer()}`)
    case 'grok':
      // Grok documents --append-system-prompt as --rules. Both take text, not a path.
      if (await takes('--rules')) {
        return cli('--rules', await pointer())
      }
    // fall through
    case 'inline':
      return (await takes('--append-system-prompt'))
        ? cli('--append-system-prompt', await pointer())
        : null
    case 'read':
      return (await takes('--read ')) ? cli('--read', await files.write(text)) : null
    case 'file':
      return (await takes('--append-system-prompt-file'))
        ? cli('--append-system-prompt-file', await files.write(text))
        : null
    case 'append': {
      if (!(await takes('--append-system-prompt'))) {
        return null
      }
      const skill =
        skills &&
        !tokens.includes('--no-skills') &&
        (await takes(launch.agent === 'omp' ? '--skill=' : '--skill '))
          ? ['--skill', skills.root.skillsRoot]
          : []
      return cli('--append-system-prompt', await files.write(text), ...skill)
    }
    case 'copilot': {
      if (files.directory.includes(',') || tokens.includes('--no-custom-instructions')) {
        return null
      }
      await files.write(text, true)
      const dirs = [env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS, files.directory].filter(Boolean).join(',')
      const root = skills?.root.skillsRoot
      return {
        command,
        env: {
          COPILOT_CUSTOM_INSTRUCTIONS_DIRS: dirs,
          ...(root && !root.includes(',') && !tokens.includes('--no-skills')
            ? { COPILOT_SKILLS_DIRS: [env.COPILOT_SKILLS_DIRS, root].filter(Boolean).join(',') }
            : {})
        }
      }
    }
    case 'KILO_CONFIG_CONTENT':
    case 'MIMOCODE_CONFIG_CONTENT':
    case 'OPENCODE_CONFIG_CONTENT':
      return openCodeContext(route, launch, invocation, env, text, files, skills)
  }
}

export async function withTerminalContext(
  launch: Launch,
  options: { userData?: string; supports?: Supports } = {}
): Promise<{ command: string; env: Record<string, string>; envToDelete?: string[] } | null> {
  const { workspaceId, agent, shell, env, recorded } = launch
  const route = terminalContextRoute(agent)
  if (
    !route ||
    !workspaceId ||
    workspaceId === FLOATING_TERMINAL_WORKTREE_ID ||
    isPersonWorkspaceKey(workspaceId) ||
    !recorded ||
    !launch.pane ||
    readEnvironmentVariable(env, 'ORCA_STRUCTURED_SESSION') ||
    readEnvironmentVariable(env, 'ORCA_AGENT_SESSION_ID')
  ) {
    return null
  }
  const sequenced = readEnvironmentVariable(env, SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV)
  const command = sequenced ?? launch.command
  const invocation = terminalInvocation(agent, command, shell, recorded, launch.cwd)
  if (!invocation) {
    return null
  }
  const policy = await terminalKnowledgePolicy(workspaceId)
  if (!policy) {
    return null
  }
  const files = await terminalContextFolder(
    options.userData ?? getAppEnvironment().getPath('userData'),
    launch.pane,
    launch.daemon
  )
  let keep = false
  try {
    const result = await prepare(
      route,
      { ...launch, command },
      invocation,
      policy,
      files,
      options.supports ?? supported
    )
    const overlay = result?.env?.ORCA_OPENCODE_CONFIG_DIR === files.directory
    const canonical = (key: string) => (process.platform === 'win32' ? key.toUpperCase() : key)
    const envToDelete = launch.envToDelete?.filter(
      (key) =>
        !overlay ||
        (canonical(key) !== 'OPENCODE_CONFIG_DIR' && canonical(key) !== 'ORCA_OPENCODE_CONFIG_DIR')
    )
    if (
      !result ||
      Object.keys(result.env ?? {}).some((key) =>
        envToDelete?.some((removed) => canonical(removed) === canonical(key))
      ) ||
      (await readSessionKnowledgePolicy(workspaceId, undefined, false)).enabled !==
        policy.enabled ||
      !policy.current()
    ) {
      return null
    }
    keep = true
    return {
      command: sequenced === undefined ? result.command : launch.command,
      ...(overlay && envToDelete ? { envToDelete } : {}),
      env: overlayEnvironmentVariables(
        env,
        {
          ...result.env,
          ...(sequenced === undefined
            ? {}
            : { [SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV]: result.command })
        },
        process.platform
      )
    }
  } finally {
    if (!keep) {
      await files.remove()
    }
  }
}
