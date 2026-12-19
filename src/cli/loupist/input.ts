import { boundedInput, rawInput } from '../../shared/loupist/input'
import { RuntimeClientError } from '../runtime/connection/types'

export async function* readStdin(
  mode: 'source' | 'json' | 'jsonl',
  limit: number,
  isolateLines = false
) {
  if (process.stdin.isTTY) {
    throw new RuntimeClientError('invalid_argument', 'Pipe UTF-8 input to stdin.')
  }
  try {
    if (mode === 'source') {
      // Preserve exact bytes, including a leading BOM, for Knowledge citations.
      const bytes = await rawInput(process.stdin, limit)
      if (bytes.length) {
        yield new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      }
      return
    }
    yield* boundedInput(process.stdin, mode === 'jsonl', limit, isolateLines)
  } catch (error) {
    if (error instanceof Error && error.message === 'frame_too_large') {
      const target = mode === 'jsonl' ? 'Each input line' : 'Input'
      const size = limit < 1048576 ? `${limit / 1024} KiB` : `${limit / 1048576} MiB`
      throw new RuntimeClientError('invalid_argument', `${target} must be at most ${size}.`)
    }
    if (
      error instanceof TypeError &&
      'code' in error &&
      error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
    ) {
      throw new RuntimeClientError('invalid_argument', 'Use UTF-8 for stdin.')
    }
    throw error
  }
}
