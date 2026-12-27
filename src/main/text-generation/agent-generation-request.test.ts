import { describe, expect, it } from 'vitest'
import { runGenerationRequest } from './agent-generation-request'
import type { CommitMessageGenerationTarget } from './source-control-text-generation-types'

describe('runGenerationRequest on a pre-dontAsk Claude CLI under an enterprise MCP config', () => {
  function enterpriseOldClaude() {
    const calls: string[][] = []
    const target: CommitMessageGenerationTarget = {
      kind: 'remote',
      cwd: '/repo',
      missingBinaryLocation: 'remote host',
      execute: async (plan) => {
        calls.push(plan.args)
        const refusal = plan.args.includes('--strict-mcp-config')
          ? 'You cannot use --strict-mcp-config when an enterprise MCP config is present'
          : plan.args.includes('dontAsk')
            ? "error: option '--permission-mode <mode>' argument 'dontAsk' is invalid."
            : null
        return refusal
          ? { stdout: '', stderr: refusal, exitCode: 1, timedOut: false }
          : { stdout: 'Cleaned.', stderr: '', exitCode: 0, timedOut: false }
      }
    }
    return { calls, target }
  }

  it('stops tool-free dictation cleanup with a coded failure instead of loading MCP tools', async () => {
    const cli = enterpriseOldClaude()
    const result = await runGenerationRequest({
      params: { agentId: 'claude', model: 'haiku' },
      prompt: 'Clean this up.',
      target: cli.target,
      operation: 'dictation-cleanup',
      spawnAgent: () => {
        throw new Error('remote targets never spawn locally')
      }
    })
    expect(result).toMatchObject({ success: false, errorCode: 'claudeCliCannotRunToolFree' })
    expect(cli.calls).toHaveLength(2)
  })
})

describe('runGenerationRequest fails closed on unavailable models for world extraction', () => {
  it('never retries Codex without --model when model_not_found occurs under world-extraction', async () => {
    const calls: string[][] = []
    const result = await runGenerationRequest({
      params: { agentId: 'codex', model: 'gpt-5.5' },
      prompt: 'Extract one fact.',
      target: {
        kind: 'remote',
        cwd: '/repo',
        missingBinaryLocation: 'remote host',
        execute: async (plan) => {
          calls.push(plan.args)
          return plan.args.includes('--model')
            ? { stdout: '', stderr: 'ERROR: model_not_found', exitCode: 1, timedOut: false }
            : { stdout: 'fallback-should-not-run', stderr: '', exitCode: 0, timedOut: false }
        }
      },
      operation: 'world-extraction',
      spawnAgent: () => {
        throw new Error('remote targets never spawn locally')
      }
    })

    expect(result.success).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('gpt-5.5')
  })

  it('never retries Copilot without --model when model is unavailable under world-extraction', async () => {
    const calls: string[][] = []
    const result = await runGenerationRequest({
      params: { agentId: 'copilot', model: 'gpt-5.4' },
      prompt: 'Extract one fact.',
      target: {
        kind: 'remote',
        cwd: '/repo',
        missingBinaryLocation: 'remote host',
        execute: async (plan) => {
          calls.push(plan.args)
          return {
            stdout: '',
            stderr: 'Error: Model "gpt-5.4" from --model flag is not available.',
            exitCode: 1,
            timedOut: false
          }
        }
      },
      operation: 'world-extraction',
      spawnAgent: () => {
        throw new Error('remote targets never spawn locally')
      }
    })

    expect(result.success).toBe(false)
    expect(calls).toHaveLength(1)
  })

  it('keeps Codex fallback retry enabled for commit-message generation', async () => {
    const calls: string[][] = []
    const result = await runGenerationRequest({
      params: { agentId: 'codex', model: 'gpt-5.5' },
      prompt: 'Write a commit message.',
      target: {
        kind: 'remote',
        cwd: '/repo',
        missingBinaryLocation: 'remote host',
        execute: async (plan) => {
          calls.push(plan.args)
          return plan.args.includes('--model')
            ? { stdout: '', stderr: 'ERROR: model_not_found', exitCode: 1, timedOut: false }
            : { stdout: 'Add regression test', stderr: '', exitCode: 0, timedOut: false }
        }
      },
      operation: 'commit-message',
      spawnAgent: () => {
        throw new Error('remote targets never spawn locally')
      }
    })

    expect(result).toMatchObject({ success: true, rawOutput: 'Add regression test' })
    expect(calls).toHaveLength(2)
  })
})
