import { mkdtemp, rm } from 'node:fs/promises'
import { readEnvironmentVariable } from '../../../shared/shell/launch/environment-overlay'
import { extractionVariables } from './environment'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonlRpcAgentConnection } from '../../jsonl-rpc/agent-connection'
import {
  buildPiRpcLaunch,
  piRpcSessionlessEnvironment,
  piSessionlessToolLimit
} from '../../pi/rpc/launch/rpc-launch'
import { checkPiRpcVersion } from '../../pi/rpc/launch/rpc-launch-resolution'
import { requireThat } from '../contract'
import type { Execution } from './processor'
import { piTurn } from './pi-turn'

const accounts = new Map([
  ['openai', 'OPENAI_API_KEY'],
  ['anthropic', 'ANTHROPIC_API_KEY']
])

export function availableAccounts(env: Record<string, string>) {
  return new Map([...accounts].filter(([, name]) => readEnvironmentVariable(env, name)?.trim()))
}

export function piExtractionEnvironment(env: Record<string, string>, provider: string) {
  const key = availableAccounts(env).get(provider)
  requireThat(key, 'unavailable')
  const names =
    provider === 'openai' ? ['OPENAI_BASE_URL', 'OPENAI_API_BASE'] : ['ANTHROPIC_BASE_URL']
  return extractionVariables(env, [key, ...names])
}

export async function executePi(command: string, env: Record<string, string>, input: Execution) {
  const { route, signal } = input
  const account = piExtractionEnvironment(env, route.provider)
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'world-'))
  try {
    const base = {
      HOME: cwd,
      PI_CODING_AGENT_DIR: join(cwd, 'agent'),
      PATH: readEnvironmentVariable(env, 'PATH') ?? '',
      TMPDIR: cwd
    }
    const release = await checkPiRpcVersion({ command, cwd, env: base, operation: { signal } })
    const tools = piSessionlessToolLimit(release, [])
    requireThat(tools === 'none', 'unavailable')
    const isolated = piRpcSessionlessEnvironment({ ...base, ...account })
    const launch = buildPiRpcLaunch({
      command,
      cwd,
      fullAccess: true,
      tools,
      ...isolated,
      envToDelete: [
        ...isolated.envToDelete,
        ...Object.keys(process.env).filter((name) => !Object.hasOwn(isolated.env, name))
      ],
      extraArgs: [
        '--no-extensions',
        '--no-skills',
        '--no-context-files',
        '--provider',
        route.provider,
        '--model',
        route.model
      ]
    })
    launch.args.push('--no-session')
    return await piTurn(input, (events) => new JsonlRpcAgentConnection(launch, events))
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
