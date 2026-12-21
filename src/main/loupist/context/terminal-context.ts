import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import type { AgentStartupShell } from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV } from '../../../shared/agent-launch/startup/setup-agent-sequencing'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../shared/workspace/identity/floating-workspace-id'
import { isPersonWorkspaceKey } from '../../../shared/workspace/identity/person-workspace-key'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { withOpenCodeSkillsPaths } from '../../acp/launch/acp-skill-roots'
import { isClaudeSideloadingRefused } from '../../claude/configuration/claude-sideload-policy'
import { terminalMcpCliSupports } from '../../mcp-servers/terminal/terminal-mcp-cli-support'
import { effectiveLaunchEnv } from '../../mcp-servers/terminal/terminal-mcp-delivery'
import { withOpenCodeInstructionsFile } from '../../opencode/opencode-inline-config'
import {
  openCodeSourceConfigDirectory,
  writeOpenCodeInstructionsConfigDir
} from '../../opencode/opencode-instructions-config-dir'
import { withOpenCodeStandaloneServer } from '../../opencode/opencode-private-server'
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

function hasRoute(agent: TuiAgent): agent is keyof typeof routes {
  return Object.hasOwn(routes, agent)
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
  const { command, shell, cwd } = launch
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
      if (await isClaudeSideloadingRefused({ env })) {
        return null
      }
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
        return cli('--append-system-prompt-file', await files.write(text), ...plugin)
      }
      return (await takes('--append-system-prompt'))
        ? cli('--append-system-prompt', await pointer(), ...plugin)
        : null
    }
    case 'codex':
      // Codex accepts a non-TOML value as a literal string, including Windows backslashes.
      return (await configuredCodexInstructions(env, cwd))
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
    case 'OPENCODE_CONFIG_CONTENT': {
      let config = env[route]
      if (
        route === 'OPENCODE_CONFIG_CONTENT' &&
        (env.ORCA_OPENCODE_PLUGIN_API === 'v2' || launch.agent === 'opencode2')
      ) {
        const standalone = withOpenCodeStandaloneServer(command, shell)
        if (standalone === command && !tokens.includes('--standalone')) {
          return null
        }
        await writeOpenCodeInstructionsConfigDir(
          files.directory,
          openCodeSourceConfigDirectory(env),
          text
        )
        return {
          command: standalone,
          env: { OPENCODE_CONFIG_DIR: files.directory, ORCA_OPENCODE_CONFIG_DIR: files.directory }
        }
      }
      const appended = withOpenCodeInstructionsFile(config, await files.write(text))
      if (!appended) {
        return null
      }
      config =
        skills && route === 'OPENCODE_CONFIG_CONTENT'
          ? (withOpenCodeSkillsPaths(appended, [skills.root.skillsRoot]) ?? appended)
          : appended
      return { command, env: { [route]: config } }
    }
  }
}

export async function withTerminalContext(
  launch: Launch,
  options: { userData?: string; supports?: Supports } = {}
): Promise<{ command: string; env: Record<string, string> } | null> {
  const { workspaceId, agent, shell, env, recorded } = launch
  if (
    !hasRoute(agent) ||
    !workspaceId ||
    workspaceId === FLOATING_TERMINAL_WORKTREE_ID ||
    isPersonWorkspaceKey(workspaceId) ||
    !recorded ||
    !launch.pane ||
    env.ORCA_STRUCTURED_SESSION ||
    env.ORCA_AGENT_SESSION_ID
  ) {
    return null
  }
  const sequenced = env[SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV]
  const command = sequenced ?? launch.command
  const invocation = terminalInvocation(agent, command, shell, recorded)
  if (!invocation) {
    return null
  }
  const policy = await terminalKnowledgePolicy(workspaceId)
  if (!policy) {
    return null
  }
  const files = await terminalContextFolder(
    options.userData ?? getAppEnvironment().getPath('userData'),
    launch.pane
  )
  let keep = false
  try {
    const result = await prepare(
      routes[agent],
      { ...launch, command },
      invocation,
      policy,
      files,
      options.supports ?? supported
    )
    if (
      !result ||
      (await readSessionKnowledgePolicy(workspaceId, undefined, false)).enabled !==
        policy.enabled ||
      !policy.current() ||
      Object.keys(result.env ?? {}).some((key) => launch.envToDelete?.includes(key))
    ) {
      return null
    }
    keep = true
    return {
      command: sequenced === undefined ? result.command : launch.command,
      env: {
        ...env,
        ...result.env,
        ...(sequenced === undefined
          ? {}
          : { [SETUP_AGENT_SEQUENCE_STARTUP_COMMAND_ENV]: result.command })
      }
    }
  } finally {
    if (!keep) {
      await files.remove()
    }
  }
}
