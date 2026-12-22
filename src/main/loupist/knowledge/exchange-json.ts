import { requireThat } from '../contract'

export const maxBytes = 64 * 1024 * 1024
export const maxRecords = 200_000

export function parseBundleJson(text: string): unknown {
  requireThat(Buffer.byteLength(text) <= maxBytes, 'frame_too_large')
  const widths: number[] = []
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted && c === '\\') {
      i++
    } else if (c === '"') {
      quoted = !quoted
    } else if (!quoted) {
      if (c === '{' || c === '[') {
        requireThat(widths.push(1) <= 12, 'invalid_bundle')
      } else if (c === ']' || c === '}') {
        widths.pop()
      } else if (c === ',') {
        const maxWidth = widths.length <= 3 ? maxRecords : 512
        requireThat(++widths[widths.length - 1] <= maxWidth, 'too_many_records')
      }
    }
  }
  return JSON.parse(text)
}
