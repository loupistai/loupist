import type { Readable } from 'node:stream'

// Restrict a child pipe to the destinations reviewed at launch, never forward arbitrary RPC.
export function readData(
  input: Readable,
  accept: (packet: unknown, size: number) => void,
  prefix = 'LOUPIST_DATA ',
  limit = 8 * 1024 * 1024 + 4096
) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let line = ''
  let skip = false
  input.on('data', (chunk: Buffer) => {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      const next = end === -1 ? chunk.length : end
      skip ||= line.length + next - offset > limit
      if (!skip) {
        line += chunk.toString('latin1', offset, next)
      }
      if (end === -1) {
        break
      }
      offset = end + 1
      const record = line
      const dropped = skip
      line = ''
      skip = false
      if (dropped) {
        accept(null, 0)
      } else if (record.startsWith(prefix)) {
        let data: unknown
        try {
          data = JSON.parse(decoder.decode(Buffer.from(record.slice(prefix.length), 'latin1')))
        } catch {
          data = null
        }
        accept(data, record.length)
      }
    }
  })
}
