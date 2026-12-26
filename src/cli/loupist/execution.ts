import {
  LoupistExecutionParams,
  type ExecutionRequest
} from '../../shared/rpc-contract/loupist-execution-params'
import { parseOrcaSessionAddress } from '../../shared/agent-session/identity/orca-session-address'
import type { CommandHandler } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'
import { getRequiredStringFlag } from '../arguments/flags'
import { writeStdoutLine } from '../output/stdout-line'

function invalid(): never {
  throw new RuntimeClientError(
    'invalid_argument',
    'Invalid execution request. Use --json and the documented flags and input.'
  )
}

async function readInput() {
  if (process.stdin.isTTY) {
    invalid()
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const data of process.stdin) {
    const chunk = Buffer.from(data)
    size += chunk.length
    if (size > 16384) {
      invalid()
    }
    chunks.push(chunk)
  }
  const value: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  )
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).some(
      (k) => !['input', 'agent', 'queue', 'schema', 'schemaVersion', 'deadline'].includes(k)
    )
  ) {
    invalid()
  }
  return value
}

function handler(action: ExecutionRequest['action']): CommandHandler {
  return async ({ client, json, flags }) => {
    if (!json) {
      invalid()
    }
    const session = getRequiredStringFlag(flags, 'session')
    const workspaceId = getRequiredStringFlag(flags, 'workspace')
    function number(name: string) {
      const raw = getRequiredStringFlag(flags, name)
      if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
        invalid()
      }
      return Number(raw)
    }
    const raw = {
      version: 1,
      workspaceId,
      sessionId: parseOrcaSessionAddress(session) ?? session,
      action,
      ...(flags.has('request-id') ? { requestId: flags.get('request-id') } : {}),
      ...(flags.has('run') ? { runId: flags.get('run') } : {}),
      ...(action === 'wait' ? { timeoutMs: number('timeout') * 1000 } : {}),
      ...(action === 'cancel' ? { revision: number('revision') } : {}),
      ...(action === 'call'
        ? { mode: flags.get('mode'), ...(await readInput().catch(invalid)) }
        : {})
    }
    const parsed = LoupistExecutionParams.safeParse(raw)
    if (!parsed.success) {
      invalid()
    }
    const request = parsed.data
    const response = await client.call(
      'loupist.execution',
      request,
      request.action === 'wait' ? { timeoutMs: request.timeoutMs + 10000 } : undefined
    )
    writeStdoutLine(JSON.stringify(response))
  }
}

export const executionHandlers: Record<string, CommandHandler> = {
  'execution agent call': handler('call'),
  'execution run show': handler('show'),
  'execution run wait': handler('wait'),
  'execution run results': handler('results'),
  'execution run claim': handler('claim'),
  'execution run cancel': handler('cancel')
}
