import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acpTextTaskLaunch, canRunAcpTextTask } from '../../acp/text-task/acp-text-task-launch'
import { GEMINI_LAUNCH_SPEC } from '../../gemini/gemini-acp-launch-spec'
import { proposal } from './contract'
import {
  buildAgentRouteChoices,
  formatExactExecutableOverride,
  validateWorldLaunchTarget
} from './desktop-agent-catalog'
import {
  executeGrokExtraction,
  executeOrcaCliExtraction,
  isolationForWorldAgent,
  isWorldProcessingAgent,
  providerForWorldAgent,
  stripSingleMarkdownJsonFence,
  WORLD_PROCESSING_AGENTS
} from './orca-agent'

afterEach(() => {
  vi.unstubAllEnvs()
})

function uninvokedExecution(agent: string) {
  const beforeSend = vi.fn(async () => {})
  return {
    beforeSend,
    input: {
      route: { agent, provider: agent, model: 'default' },
      prompt: 'Extract one fact.',
      signal: new AbortController().signal,
      beforeSend
    }
  }
}

describe('orca-agent world processing', () => {
  it('classifies tool-free vs read-only-sandbox agents explicitly', () => {
    for (const agent of ['pi', 'claude', 'antigravity']) {
      expect(isolationForWorldAgent(agent)).toBe('tool-free')
    }
    for (const agent of [
      'codex',
      'cursor',
      'grok',
      'opencode',
      'opencode2',
      'kimi',
      'dsh',
      'jcode',
      'omp'
    ]) {
      expect(isolationForWorldAgent(agent)).toBe('read-only-sandbox')
    }
  })

  it('withholds and rejects Copilot from World extraction routes', async () => {
    expect(WORLD_PROCESSING_AGENTS).not.toContain('copilot')
    expect(isWorldProcessingAgent('copilot')).toBe(false)
    expect(buildAgentRouteChoices('copilot', [{ id: 'gpt-5.4', label: 'GPT-5.4' }])).toEqual([])
    expect(
      validateWorldLaunchTarget('copilot', {
        command: '/usr/local/bin/copilot',
        prefixArgs: [],
        env: {}
      })
    ).toEqual({ ok: false, reason: 'host' })

    const exec = uninvokedExecution('copilot')
    await expect(executeOrcaCliExtraction('copilot', {}, exec.input)).rejects.toThrow('unavailable')
    expect(exec.beforeSend).not.toHaveBeenCalled()
  })

  it('withholds Gemini from World extraction and enforces the ACP disposable-home guard', async () => {
    expect(WORLD_PROCESSING_AGENTS).not.toContain('gemini')
    expect(isWorldProcessingAgent('gemini')).toBe(false)
    expect(buildAgentRouteChoices('gemini', [{ id: 'default', label: 'Default' }])).toEqual([])
    expect(
      validateWorldLaunchTarget('gemini', {
        command: '/usr/local/bin/gemini',
        prefixArgs: [],
        env: {}
      })
    ).toEqual({ ok: false, reason: 'host' })

    const exec = uninvokedExecution('gemini')
    await expect(executeOrcaCliExtraction('gemini', {}, exec.input)).rejects.toThrow('unavailable')
    expect(exec.beforeSend).not.toHaveBeenCalled()

    expect(canRunAcpTextTask(GEMINI_LAUNCH_SPEC)).toBe(false)
    await expect(
      acpTextTaskLaunch(
        GEMINI_LAUNCH_SPEC,
        { variable: 'GEMINI_CLI_HOME', path: '/tmp/gemini-home' },
        { dataDirectory: tmpdir() }
      )
    ).resolves.toBeNull()
  })

  it('rejects CLI prefix-argument overrides before execution', async () => {
    expect(
      validateWorldLaunchTarget('claude', {
        command: '/usr/local/bin/claude',
        prefixArgs: ['--profile', 'work'],
        env: {}
      })
    ).toEqual({ ok: false, reason: 'host' })

    const claudePrefixExec = uninvokedExecution('claude')
    await expect(
      executeOrcaCliExtraction(
        'claude',
        {},
        claudePrefixExec.input,
        '/usr/local/bin/claude --profile work'
      )
    ).rejects.toThrow('unavailable')
    expect(claudePrefixExec.beforeSend).not.toHaveBeenCalled()

    const grokPrefixExec = uninvokedExecution('grok')
    await expect(
      executeGrokExtraction(
        {
          command: '/usr/local/bin/grok',
          args: [],
          prefixArgs: ['--profile', 'work'],
          env: {}
        },
        grokPrefixExec.input
      )
    ).rejects.toThrow('unavailable')
    expect(grokPrefixExec.beforeSend).not.toHaveBeenCalled()

    expect(formatExactExecutableOverride('/Applications/My Tools/claude', 'darwin')).toBe(
      '"/Applications/My Tools/claude"'
    )
    expect(formatExactExecutableOverride('C:\\Program Files\\Claude\\claude.exe', 'win32')).toBe(
      '"C:\\Program Files\\Claude\\claude.exe"'
    )
    expect(
      validateWorldLaunchTarget(
        'claude',
        {
          command: '/Applications/My Tools/claude',
          prefixArgs: [],
          env: { ANTHROPIC_API_KEY: 'sk-ant-test' }
        },
        'darwin'
      )
    ).toEqual({ ok: true, executableOverride: '"/Applications/My Tools/claude"' })
    expect(
      validateWorldLaunchTarget(
        'codex',
        { command: '/Applications/My Tools/codex', prefixArgs: [], env: {} },
        'darwin'
      )
    ).toEqual({ ok: true, executableOverride: '"/Applications/My Tools/codex"' })
  })

  it('withholds CLI-only Claude profiles and blocks Claude CLI execution even with API key', async () => {
    expect(
      validateWorldLaunchTarget('claude', {
        command: '/usr/local/bin/claude',
        prefixArgs: [],
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-token',
          CLAUDE_CONFIG_DIR: '/tmp/claude-profile'
        }
      })
    ).toEqual({ ok: false, reason: 'account' })

    expect(
      validateWorldLaunchTarget('claude', {
        command: '/usr/local/bin/claude',
        prefixArgs: [],
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' }
      })
    ).toEqual({ ok: true, executableOverride: '/usr/local/bin/claude' })

    const cliTokenExec = uninvokedExecution('claude')
    await expect(
      executeOrcaCliExtraction(
        'claude',
        { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-token' },
        cliTokenExec.input
      )
    ).rejects.toThrow('unavailable')
    expect(cliTokenExec.beforeSend).not.toHaveBeenCalled()

    const apiKeyCliExec = uninvokedExecution('claude')
    await expect(
      executeOrcaCliExtraction('claude', { ANTHROPIC_API_KEY: 'sk-ant-test' }, apiKeyCliExec.input)
    ).rejects.toThrow('unavailable')
    expect(apiKeyCliExec.beforeSend).not.toHaveBeenCalled()
  })

  it('resolves provider provenance across direct agents and compound model ids', () => {
    expect(providerForWorldAgent('claude')).toBe('anthropic')
    expect(providerForWorldAgent('codex')).toBe('openai')
    expect(providerForWorldAgent('grok')).toBe('xai')
    expect(providerForWorldAgent('opencode', 'opencode/gpt-5.4-mini')).toBe('opencode')
    expect(providerForWorldAgent('pi', 'openai/gpt-5')).toBe('openai')
  })

  it('unwraps a single outer json fence while keeping prose-wrapped output strict-rejected', () => {
    const runId = '62a8b67d-0bdd-4828-a842-9308a0494095'
    const raw = JSON.stringify({
      type: 'loupist.result',
      version: 1,
      runId,
      result: { from: 'NVIDIA', relation: 'sources_hbm_from', to: 'SK Hynix' }
    })

    const fenced = `\`\`\`json\n${raw}\n\`\`\``
    expect(proposal(runId, stripSingleMarkdownJsonFence(fenced))).toEqual({
      from: 'NVIDIA',
      relation: 'sources_hbm_from',
      to: 'SK Hynix'
    })
    expect(proposal(runId, stripSingleMarkdownJsonFence(raw))).toEqual({
      from: 'NVIDIA',
      relation: 'sources_hbm_from',
      to: 'SK Hynix'
    })

    const proseWrapped = `Here is the JSON result:\n${fenced}`
    expect(() => proposal(runId, stripSingleMarkdownJsonFence(proseWrapped))).toThrow()
  })
})
