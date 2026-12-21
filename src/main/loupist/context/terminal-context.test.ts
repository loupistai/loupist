import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import {
  buildAgentStartupPlan,
  buildAgentDraftLaunchPlan
} from '../../../shared/agent-launch/startup/tui-agent-startup'
import { buildAgentResumeStartupPlan } from '../../../shared/agent-launch/startup/tui-agent-resume-startup'
import {
  tokenizeStartupCommand,
  type AgentStartupShell
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { registerChatKnowledgeSettingsPort } from './chat-knowledge-settings'
import { terminalInvocation } from './terminal-command'
import { withTerminalContext } from './terminal-context'

let userData: string
let enabled: boolean
let rules: string | undefined
let bot: boolean
let unregister: () => void
const secret = `PRIVATE 한글 "\n$HOME $(touch marker) & %PATH% ${'x'.repeat(32000)}`
const workspaceId = 'folder:synthetic'
const pane = 'pane-1'
const supports = async () => true

beforeEach(async () => {
  userData = await mkdtemp(join(tmpdir(), "Application Support Loupist 한글 user's data & "))
  enabled = true
  rules = secret
  bot = false
  unregister = registerChatKnowledgeSettingsPort({
    isEnabled: async (id, session) => enabled && id === workspaceId && session === undefined,
    hasKnowledgeContent: async () => true,
    terminalWorkspace: async () => ({ bot, current: () => true, readRules: async () => rules })
  })
})
afterEach(async () => {
  unregister()
  await rm(userData, { recursive: true, force: true })
})

function start(agent: TuiAgent, shell: AgentStartupShell, prompt = '', agentArgs?: string) {
  const platform = shell === 'posix' ? 'linux' : 'win32'
  const plan = buildAgentStartupPlan({
    agent,
    shell,
    platform,
    cmdOverrides: {},
    prompt,
    agentArgs,
    allowEmptyPromptLaunch: true
  })!
  return {
    agent,
    command: plan.launchCommand,
    recorded: plan.launchConfig.agentCommand!,
    shell,
    workspaceId,
    pane,
    env: {
      HOME: userData,
      CODEX_HOME: userData,
      CLAUDE_CONFIG_DIR: userData,
      OPENCODE_CONFIG_DIR: join(userData, 'user-config'),
      ...plan.env
    }
  }
}

function argv(line: string, shell: AgentStartupShell) {
  const parsed = tokenizeStartupCommand(line, shell)
  if (!parsed.ok) {
    throw new Error(parsed.error)
  }
  return parsed.tokens
}

const file = async (directory = userData) => {
  const root = join(directory, 'terminal-context')
  const names = await readdir(root)
  expect(names).toHaveLength(1)
  return join(root, names[0], 'loupist.instructions.md')
}

describe.each(['posix', 'powershell', 'cmd'] as const)('%s', (shell) => {
  it('quotes a drive path and rejects control bytes or a line the shell would truncate', () => {
    const launch = terminalInvocation('claude', 'claude', shell, 'claude')!
    const path = "C:\\My 한글 & user's data\\context.md"
    const command = launch.withArgs('--append-system-prompt-file', path)!
    expect(argv(command, shell)).toEqual(['claude', '--append-system-prompt-file', path])
    expect(launch.withArgs('bad\npath')).toBeNull()
    if (shell !== 'posix') {
      expect(launch.withArgs('a'.repeat(32000))).toBeNull()
    }
  })

  it.each([
    ['claude', '--append-system-prompt-file'],
    ['claude-agent-teams', '--append-system-prompt-file'],
    ['pi', '--append-system-prompt'],
    ['aug', '--append-system-prompt'],
    ['droid', '--append-system-prompt-file'],
    ['aider', '--read'],
    ['minimax-code', '--append-system-prompt-file'],
    ['grok', '--rules'],
    ['codex', '-c'],
    ['openclaude', '--append-system-prompt'],
    ['codebuddy', '--append-system-prompt']
  ] as const)(
    'keeps %s options and prompt boundaries with a private snapshot',
    async (agent, flag) => {
      const launch = start(agent, shell, '삼성전자 -- $HOME & chart', '--model fast')
      const result = await withTerminalContext(launch, { userData, supports })
      expect(result).not.toBeNull()
      const snapshot = await file()
      const before = argv(launch.command, shell)
      const after = argv(result!.command, shell)
      const index = after.indexOf(flag)
      expect(index).toBeGreaterThan(0)
      const inline = ['grok', 'codex', 'codebuddy', 'openclaude'].includes(agent)
      expect(after[index + 1]).toEqual(inline ? expect.stringContaining(snapshot) : snapshot)
      if (agent === 'codex') {
        expect(after[index + 1]).toMatch(/^developer_instructions=.*loupist/)
      }
      if (agent === 'claude' || agent === 'claude-agent-teams') {
        const insertion = after.indexOf('--system-prompt-snapshot')
        expect(insertion).toBeGreaterThan(after.indexOf('--model'))
        expect(after[insertion + 1]).toBe('off')
        expect([...after.slice(0, insertion), ...after.slice(index + 2)]).toEqual(before)
      } else {
        expect(after.slice(-before.length + index)).toEqual(before.slice(index))
      }
      expect(JSON.stringify(result)).not.toContain('PRIVATE')
      expect(result!.command.length).toBeLessThan(8191)
      expect(await readFile(snapshot, 'utf8')).toContain(JSON.stringify(secret))
    }
  )

  it('preserves OMP fresh-session guards and draft cleanup', async () => {
    for (const draft of [false, true]) {
      const launch = start('omp', shell, 'chart')
      if (draft) {
        launch.command = buildAgentDraftLaunchPlan({
          agent: 'omp',
          shell,
          platform: shell === 'posix' ? 'darwin' : 'win32',
          cmdOverrides: {},
          agentArgs: '--model fast',
          draft: 'unsent'
        })!.launchCommand
      }
      const result = await withTerminalContext(launch, { userData, supports })
      const base = result!.command
      expect(base).toContain('--append-system-prompt')
      expect(base).toContain('ORCA_OMP_FRESH_CONFIG')
      if (draft) {
        expect(base).toContain('fast')
      }
      expect(base.includes('ORCA_OMP_PREFILL')).toBe(draft)
      expect(base.includes('chart')).toBe(!draft)
    }
  })

  it.each([
    ['opencode', 'OPENCODE_CONFIG_CONTENT'],
    ['mimo-code', 'MIMOCODE_CONFIG_CONTENT'],
    ['kilo', 'KILO_CONFIG_CONTENT']
  ] as const)('appends %s without dropping configured instructions', async (agent, key) => {
    const launch = start(agent, shell)
    const result = await withTerminalContext(
      { ...launch, env: { ...launch.env, [key]: '{"instructions":["own.md"],"model":"own"}' } },
      { userData, supports }
    )
    expect(result?.command).toBe(launch.command)
    expect(JSON.parse(result!.env[key])).toMatchObject({
      model: 'own',
      instructions: ['own.md', await file()]
    })
  })

  it('isolates OpenCode 2 global instructions and Copilot rules from user files', async () => {
    const launch = start('opencode2', shell)
    const own = launch.env.OPENCODE_CONFIG_DIR
    await mkdir(own)
    await writeFile(join(own, 'AGENTS.md'), 'USER')
    const open = await withTerminalContext(
      { ...launch, envToDelete: ['ORCA_OPENCODE_CONFIG_DIR', 'UNRELATED'] },
      { userData, supports }
    )
    expect(open?.envToDelete).toEqual(['UNRELATED'])
    expect(open?.env.ORCA_OPENCODE_CONFIG_DIR).toBe(open?.env.OPENCODE_CONFIG_DIR)
    expect(await readFile(join(open!.env.OPENCODE_CONFIG_DIR, 'AGENTS.md'), 'utf8')).toMatch(
      /^USER[\s\S]*PRIVATE/
    )
    expect(await readFile(join(own, 'AGENTS.md'), 'utf8')).toBe('USER')
    const copilot = start('copilot', shell)
    const result = await withTerminalContext(
      { ...copilot, env: { ...copilot.env, COPILOT_CUSTOM_INSTRUCTIONS_DIRS: 'mine' } },
      { userData, supports }
    )
    const [original, directory] = result!.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.split(',')
    expect(original).toBe('mine')
    expect(
      await readFile(join(directory, '.github', 'instructions', 'loupist.instructions.md'), 'utf8')
    ).toContain('PRIVATE')
  })
})

it('resamples workspace policy without persisting rules or the first launch path on resume', async () => {
  const launch = start('codex', 'posix')
  const first = await withTerminalContext(launch, { userData, supports })
  const original = await file()
  expect(argv(first!.command, 'posix')[2]).toContain(original)
  enabled = false
  const plan = buildAgentResumeStartupPlan({
    agent: 'codex',
    platform: 'darwin',
    cmdOverrides: {},
    agentCommand: launch.recorded,
    providerSession: { key: 'session_id', id: '1234' }
  })!
  expect(JSON.stringify(plan.launchConfig)).not.toContain('terminal-context')
  const second = await withTerminalContext(
    { ...launch, command: plan.launchCommand },
    { userData, supports }
  )
  expect(argv(second!.command, 'posix')[2]).not.toContain(original)
  expect(argv(second!.command, 'posix').slice(-2)).toEqual(['resume', '1234'])
  const snapshot = argv(second!.command, 'posix')[2].split('local file: ').at(-1)!
  const off = await readFile(snapshot, 'utf8')
  expect(off).not.toContain('PRIVATE')
  expect(off).toContain('Knowledge is now OFF')
  expect(off).not.toContain('loupist-research')
  expect(await readFile(original, 'utf8')).toContain('PRIVATE')
})

it('includes Knowledge without inactive rules and keeps workspace rules out of bot homes', async () => {
  rules = undefined
  const launch = start('pi', 'posix')
  const on = await withTerminalContext(launch, { userData, supports })
  const text = await readFile(argv(on!.command, 'posix')[2], 'utf8')
  expect(text).toContain('loupist-research')
  expect(text).not.toContain('## My Rules')
  bot = true
  rules = secret
  const home = await withTerminalContext(launch, { userData, supports })
  const botText = await readFile(argv(home!.command, 'posix')[2], 'utf8')
  expect(botText).toContain('id:@source')
  expect(botText).not.toContain('PRIVATE')
})

it('leaves noninteractive, custom, unowned and unsupported launches alone', async () => {
  const launch = start('codex', 'posix')
  for (const input of [
    { ...launch, recorded: '' },
    { ...launch, command: 'bash' },
    { ...launch, command: 'codex exec hi' },
    { ...launch, command: 'codex --sandbox read-only' },
    { ...launch, command: 'codex -c sandbox_mode=read-only' },
    { ...launch, command: 'codex -c developer_instructions=mine' },
    { ...launch, command: 'codex -c profiles.work.developer_instructions=mine' },
    { ...launch, command: 'codex; echo ignored' },
    { ...launch, command: 'wrapper -- codex' },
    { ...launch, workspaceId: 'person:home:bot:account' },
    { ...launch, env: { ORCA_STRUCTURED_SESSION: '1' } },
    start('claude', 'cmd', '', '--system-prompt mine'),
    start('claude', 'posix', '', '--prefill -- --system-prompt mine'),
    start('copilot', 'posix', '', '--prompt hi'),
    start('omp', 'powershell', '', '--append-system-prompt=mine'),
    start('grok', 'posix', '', '--rules own'),
    start('aider', 'posix', '', '--message task'),
    start('gemini', 'posix')
  ]) {
    expect(await withTerminalContext(input, { userData, supports })).toBeNull()
  }
  expect(await readdir(userData)).toEqual([])
  await writeFile(join(userData, 'work.config.toml'), 'developer_instructions="mine"')
  expect(
    await withTerminalContext({ ...launch, command: 'codex -p work' }, { userData, supports })
  ).toBeNull()
  await writeFile(join(userData, 'config.toml'), 'developer_instructions="mine"')
  expect(await withTerminalContext(launch, { userData, supports })).toBeNull()
  unregister()
  expect(await withTerminalContext(launch, { userData, supports })).toBeNull()
})

it('discards a snapshot if Knowledge changes during CLI detection', async () => {
  const result = await withTerminalContext(start('claude', 'posix'), {
    userData,
    supports: async () => {
      enabled = false
      return true
    }
  })
  expect(result).toBeNull()
  expect(await readdir(join(userData, 'terminal-context'))).toEqual([])
})

it('keeps explicit Claude snapshot behavior and flags ahead of an Application Support path', async () => {
  const launch = start('claude', 'posix')
  const command = 'claude --resume abc --permission-mode plan --system-prompt-snapshot on -- hello'
  const result = await withTerminalContext({ ...launch, command }, { userData, supports })
  const args = argv(result!.command, 'posix')
  expect(args.slice(0, 7)).toEqual([
    'claude',
    '--resume',
    'abc',
    '--permission-mode',
    'plan',
    '--system-prompt-snapshot',
    'on'
  ])
  expect(args.filter((arg) => arg === '--system-prompt-snapshot')).toHaveLength(1)
  expect(args.slice(-4)).toEqual(['--append-system-prompt-file', await file(), '--', 'hello'])
})

it('keeps the working directory and restores just the two OpenCode overlay variables', async () => {
  const launch = start('opencode2', 'posix')
  const result = await withTerminalContext(
    {
      ...launch,
      command: "cd '/work/a b' && opencode2 --session abc",
      envToDelete: ['OPENCODE_CONFIG_DIR', 'ORCA_OPENCODE_CONFIG_DIR', 'KEEP_DELETED']
    },
    { userData, supports }
  )
  expect(result?.command).toBe("cd '/work/a b' && opencode2 --standalone --session abc")
  expect(result?.envToDelete).toEqual(['KEEP_DELETED'])
  expect(await readFile(join(result!.env.OPENCODE_CONFIG_DIR, 'AGENTS.md'), 'utf8')).toContain(
    'PRIVATE'
  )
})

it('keeps the setup gate unchanged and omits unsupported flags on older CLIs', async () => {
  const launch = start('claude', 'posix')
  const input = {
    ...launch,
    command: 'wait-for-setup',
    env: { ...launch.env, ORCA_SEQUENCED_STARTUP_COMMAND: launch.command }
  }
  const result = await withTerminalContext(input, {
    userData,
    supports: async (_, flag) => flag === '--append-system-prompt'
  })
  expect(result?.command).toBe('wait-for-setup')
  expect(argv(result!.env.ORCA_SEQUENCED_STARTUP_COMMAND, 'posix')[1]).toBe(
    '--append-system-prompt'
  )
  expect(await withTerminalContext(input, { userData, supports: async () => false })).toBeNull()
})
