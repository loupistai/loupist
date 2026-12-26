import type { Readable } from 'node:stream'

// Restrict a child pipe to the destinations reviewed at launch, never forward arbitrary RPC.
export function readData(
  input: Readable,
  accept: (packet: unknown, size: number) => void,
  prefix = 'LOUPIST_DATA ',
  limit = 8 * 1024 * 1024 + 4096
) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const marker = Buffer.from(prefix)
  const parts: Buffer[] = []
  let size = 0
  input.on('data', (chunk: Buffer) => {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      const next = end === -1 ? chunk.length : end
      const length = size + next - offset
      if (length > limit) {
        parts.length = 0
      } else if (size || end === -1) {
        // Bound the number of retained buffers even for a stream of single-byte writes.
        const page = Math.min(64 * 1024, limit)
        while (offset < next) {
          const at = size % page
          if (!at) {
            parts.push(Buffer.allocUnsafe(page))
          }
          const bytes = chunk.copy(parts.at(-1)!, at, offset, next)
          offset += bytes
          size += bytes
        }
      }
      if (end === -1) {
        size = length
        break
      }
      const record = parts.length ? Buffer.concat(parts, length) : chunk.subarray(offset, end)
      parts.length = 0
      size = 0
      offset = end + 1
      if (length > limit) {
        accept(null, 0)
      } else if (record.subarray(0, marker.length).equals(marker)) {
        let data: unknown
        try {
          data = JSON.parse(decoder.decode(record.subarray(marker.length)))
        } catch {
          data = null
        }
        accept(data, length)
      }
    }
  })
}
