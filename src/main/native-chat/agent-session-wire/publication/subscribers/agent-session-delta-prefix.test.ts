import { describe, expect, it } from 'vitest'
import {
  AGENT_SESSION_STREAMED_TEXT_TRUNCATION_MARKER,
  appendWithinUtf8ByteLimit
} from './agent-session-delta-prefix'

describe('appendWithinUtf8ByteLimit', () => {
  it('keeps a surrogate pair split across chunks whole when it truncates', () => {
    const marker = AGENT_SESSION_STREAMED_TEXT_TRUNCATION_MARKER
    const markerBytes = Buffer.byteLength(marker)
    for (const [prefix, start, available, retained] of [
      ['ab\uD83D', '\uDE00', 10, 'ab😀xxxx'],
      ['ab\uD83D', '\uDE00', 7, 'ab😀x'],
      ['\uD83D', '😀', 7, '\uFFFD😀'],
      ['\uD83D', '😀', 4, '\uFFFD']
    ] as const) {
      const delta = start + 'x'.repeat(64)
      const next = appendWithinUtf8ByteLimit(
        [prefix],
        Buffer.byteLength(prefix),
        delta,
        Buffer.byteLength(delta),
        markerBytes + available
      )
      expect(next).toEqual({
        chunks: [retained + marker],
        retainedBytes: Buffer.byteLength(retained) + markerBytes,
        truncated: true
      })
    }
  })
})
