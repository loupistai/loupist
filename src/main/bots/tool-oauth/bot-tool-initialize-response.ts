import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

// The initialize answer is small; a body past this, or no answer, isn't one.
const INITIALIZE_BYTES = 64 * 1024
const InitializeResponse = lazyZodSchema(() =>
  z.object({
    jsonrpc: z.literal('2.0'),
    id: z.literal(1),
    result: z.unknown()
  })
)

/** The JSON-RPC answer to our `initialize`, carrying a complete MCP initialize result. */
const isInitializeResult = async (text: string): Promise<boolean> => {
  try {
    const response = InitializeResponse.safeParse(JSON.parse(text))
    if (!response.success) {
      return false
    }
    const { InitializeResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
    return InitializeResultSchema.safeParse(response.data.result).success
  } catch {
    return false
  }
}

/**
 * Whether the body is an MCP `initialize` result, as JSON or as the first matching SSE event;
 * reading stops there, since an event stream may stay open.
 */
export async function answersInitialize(response: Response): Promise<boolean> {
  const type = response.headers.get('content-type') ?? ''
  const sse = /^text\/event-stream/i.test(type)
  if (!sse && !/^application\/json/i.test(type)) {
    return false
  }
  const reader = response.body?.getReader()
  if (!reader) {
    return false
  }
  const decoder = new TextDecoder()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (value) {
        text += decoder.decode(value, { stream: true })
      }
      if (text.length > INITIALIZE_BYTES) {
        return false
      }
      if (sse) {
        // Each event's data lines joined (the SSE spec); a later event may be the answer.
        const events = text.replace(/\r\n?/g, '\n').split('\n\n')
        const complete = done ? events : events.slice(0, -1)
        for (const event of complete) {
          const data = event
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n')
          if (data && (await isInitializeResult(data))) {
            return true
          }
        }
      }
      if (done) {
        return !sse && (await isInitializeResult(text))
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
