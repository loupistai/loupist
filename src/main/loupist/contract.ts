import { LoupistDomainError } from '../../shared/loupist/domain-error'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { structuredAgentSessionDomainFingerprint } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { id, type resultSchema } from '../../shared/rpc-contract/loupist-execution-params'

// Supplied by the host's route and caller resolver. Never deserialize these fields from stdin.
export type Principal = {
  hostId: string
  projectId: string
  workspaceId: string
  viewerId: string
  callerKey: string
}

export function owner(p: Principal) {
  return [p.hostId, p.projectId, p.workspaceId, p.viewerId, p.callerKey]
}

// The v1 domain binds existing grants, receipts and stored revisions.
export function key(domain: string, ...parts: unknown[]) {
  return structuredAgentSessionDomainFingerprint({
    domain: `aie.v1.${domain}`,
    sessionId: '',
    fields: { parts }
  })
}

export function requireThat(check: unknown, reason: string): asserts check {
  if (!check) {
    throw new LoupistDomainError(reason)
  }
}

export const resultValues = lazyZodSchema(() =>
  z.record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
)
export type TypedResult = z.infer<typeof resultValues>
const frame = lazyZodSchema(() =>
  z.strictObject({
    type: z.literal('loupist.result'),
    version: z.literal(1),
    runId: id,
    result: resultValues
  })
)

export function parseResult(
  schema: z.infer<typeof resultSchema>,
  runId: string,
  output: string
): TypedResult | undefined {
  if (Buffer.byteLength(output) > 16384) {
    return
  }
  try {
    const parsed = frame.safeParse(
      JSON.parse(output, (name, value: unknown) => {
        requireThat(name !== '__proto__', 'invalid_result')
        return value
      })
    )
    if (!parsed.success || parsed.data.runId !== runId) {
      return
    }
    const values = parsed.data.result
    if (Object.keys(values).length !== schema.required.length) {
      return
    }
    for (const name of schema.required) {
      const type = schema.properties[name]?.type
      if (
        !Object.hasOwn(values, name) ||
        (type === 'integer' ? !Number.isSafeInteger(values[name]) : typeof values[name] !== type)
      ) {
        return
      }
    }
    return values
  } catch {
    return undefined
  }
}
