import { mkdtemp, rm } from 'node:fs/promises'
import { readEnvironmentVariable } from '../../../shared/shell/launch/environment-overlay'
import { extractionVariables } from './environment'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadClaudeAgentSdk } from '../../claude/claude-agent-sdk-loader'
import { createClaudeCodeProcessSpawn } from '../../claude/child-process/claude-agent-sdk-process-spawn'
import { claudeReadOnlyOptions } from '../../claude/claude-structured-read-only-options'
import { claudeEffortLevel } from '../../claude/structured/launch/claude-structured-options'
import { requireThat } from '../contract'
import type { Execution } from './processor'

// Keep account routing while excluding configuration, plugins and unrelated provider credentials.
export function claudeExtractionEnvironment(env: Record<string, string>) {
  const cloud = ['BEDROCK', 'VERTEX', 'FOUNDRY'].find((backend) =>
    /^(?:1|true)$/i.test(readEnvironmentVariable(env, `CLAUDE_CODE_USE_${backend}`) ?? '')
  )
  const common = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS']
  const keys =
    cloud === 'BEDROCK'
      ? [
          'AWS_ACCESS_KEY_ID',
          'AWS_SECRET_ACCESS_KEY',
          'AWS_SESSION_TOKEN',
          'AWS_REGION',
          'AWS_DEFAULT_REGION',
          'AWS_BEARER_TOKEN_BEDROCK',
          'ANTHROPIC_BEDROCK_BASE_URL'
        ]
      : cloud === 'VERTEX'
        ? [
            'ANTHROPIC_VERTEX_PROJECT_ID',
            'CLOUD_ML_REGION',
            'GOOGLE_APPLICATION_CREDENTIALS',
            'ANTHROPIC_VERTEX_BASE_URL'
          ]
        : cloud === 'FOUNDRY'
          ? [
              'ANTHROPIC_FOUNDRY_RESOURCE',
              'ANTHROPIC_FOUNDRY_API_KEY',
              'ANTHROPIC_FOUNDRY_BASE_URL'
            ]
          : ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']
  if (!cloud && !keys.some((name) => readEnvironmentVariable(env, name)?.trim())) {
    return undefined
  }
  if (cloud) {
    keys.push(`CLAUDE_CODE_USE_${cloud}`)
  }
  return extractionVariables(env, [...common, ...keys])
}

export async function executeClaude(
  command: string,
  env: Record<string, string>,
  input: Execution
) {
  const { route, signal, prompt } = input
  const account = claudeExtractionEnvironment(env)
  requireThat(account, 'unavailable')
  const effort = route.effort ? claudeEffortLevel(route.effort) : undefined
  requireThat(!route.effort || effort !== undefined, 'unavailable')
  const { query } = await loadClaudeAgentSdk()
  const cwd = await mkdtemp(join(tmpdir(), 'world-'))
  const abortController = new AbortController()
  const cancel = () => abortController.abort()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const spawner = createClaudeCodeProcessSpawn(undefined, process.platform, {
      pathToClaudeCodeExecutable: command
    })
    await input.beforeSend()
    signal.throwIfAborted()
    const isolated = {
      HOME: cwd,
      TMPDIR: cwd,
      CLAUDE_CONFIG_DIR: cwd,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      PATH: readEnvironmentVariable(env, 'PATH') ?? '',
      ...account
    }
    const turn = query({
      prompt,
      options: {
        ...claudeReadOnlyOptions('reply-only'),
        cwd,
        abortController,
        model: route.model,
        ...(effort ? { effort } : {}),
        pathToClaudeCodeExecutable: command,
        spawnClaudeCodeProcess: (options) => spawner.spawn({ ...options, env: isolated }),
        settingSources: [],
        mcpServers: {},
        plugins: [],
        maxTurns: 1,
        env: isolated
      }
    })
    try {
      let answer: string | undefined
      let session: string | undefined
      let complete = false
      for await (const message of turn) {
        signal.throwIfAborted()
        if ('session_id' in message) {
          session ??= message.session_id
          requireThat(session === message.session_id, 'mismatch')
        }
        if (message.type === 'assistant') {
          requireThat(!complete && message.message.model === route.model, 'mismatch')
          for (const block of message.message.content) {
            requireThat(answer === undefined, 'invalid')
            if (block.type === 'thinking' || block.type === 'redacted_thinking') {
              continue
            }
            requireThat(
              block.type === 'text' && Buffer.byteLength(block.text) <= 128 * 1024,
              'invalid'
            )
            answer = block.text
          }
        }
        if (message.type === 'result') {
          requireThat(
            !complete &&
              message.subtype === 'success' &&
              !message.is_error &&
              answer === message.result,
            'invalid'
          )
          complete = true
        }
      }
      requireThat(complete && answer, 'unverified')
      return answer
    } finally {
      turn.close()
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    await rm(cwd, { force: true, recursive: true })
  }
}
