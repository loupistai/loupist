import { normalize, split } from './lens-sections'

const tokens = /[\p{L}\p{M}\p{N}]{2,}/gu
const references = /\[\^[a-zA-Z0-9_-]{1,96}\]/g
const gap = '\n\n[…]\n\n'

export function excerptBody(text: string, limit = 4096, query = '') {
  if (text.length <= limit) {
    return text.toWellFormed()
  }
  if (limit < 512) {
    return text.slice(0, Math.max(0, limit)).toWellFormed()
  }

  const head = text.slice(0, Math.floor(limit * 0.28)).trimEnd()
  const tail = text.slice(-Math.floor(limit * 0.24)).trimStart()
  const middle = text.slice(head.length, text.length - tail.length)
  const terms = [...new Set(normalize(query).match(tokens))].slice(0, 32)
  const budget = limit - head.length - tail.length - 2 * gap.length
  const block = Math.min(800, Math.floor(budget / 2))
  // Score bounded pieces so a long section cannot hide a match near its end.
  const pieces: { text: string; score: number; order: number; heading: string }[] = []
  const headings = new Set<string>()
  for (const section of split(middle)) {
    if (section.heading && headings.size < 8) {
      headings.add(section.heading)
    }
    for (let offset = 0; offset < section.text.length; offset += block) {
      const part = section.text.slice(offset, offset + block).trim()
      if (!part) {
        continue
      }
      const citations = part.match(references)?.length ?? 0
      const prose = normalize(part.replace(references, ''))
      const numbers = new Set(prose.match(/\p{N}+(?:[.,]\p{N}+)*/gu))
      const distinct = new Set(prose.match(tokens))
      let score =
        Math.min(4, citations) + Math.min(3, numbers.size) + Math.min(1, distinct.size / 32)
      for (const term of terms) {
        if (prose.includes(term)) {
          score += section.heading.includes(term) ? 12 : 8
        }
      }
      pieces.push({ text: part, score, order: pieces.length, heading: section.heading })
    }
  }
  const markerBudget = Math.min(256, Math.floor(budget / 4))
  let remaining = budget - markerBudget
  const selected: typeof pieces = []
  const seen = new Set<string>()
  for (const piece of pieces.sort((a, b) => b.score - a.score || a.order - b.order)) {
    if (remaining < 1 || piece.score === 0) {
      break
    }
    if (piece.text.length > remaining || seen.has(piece.text)) {
      continue
    }
    selected.push(piece)
    headings.delete(piece.heading)
    seen.add(piece.text)
    remaining -= piece.text.length + gap.length
  }
  const omitted = [...headings].map((heading) => heading.slice(0, 48))
  const label = `\n\n[… omitted sections: ${omitted.join(', ')} …]\n\n`
  const marker = omitted.length && label.length <= markerBudget ? label : gap
  const body = selected
    .sort((a, b) => a.order - b.order)
    .map((part) => part.text)
    .join(gap)
  return [head, marker, body, body && gap, tail].join('').toWellFormed()
}
