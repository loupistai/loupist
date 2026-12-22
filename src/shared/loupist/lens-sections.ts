import { LoupistDomainError } from './domain-error'
type Section = { heading: string; depth: number; text: string; owned: boolean }
export const normalize = (s: string) =>
  s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

export function split(body: string) {
  const parts: Section[] = []
  let part: Section = { heading: '', depth: 0, text: '', owned: false }
  let fence = ''
  for (const line of body.split(/(?<=\n)|(?<=\r)(?!\n)/)) {
    const raw = line.trimEnd()
    const ticks = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(raw)
    if (fence) {
      if (ticks && !ticks[2] && ticks[1].startsWith(fence)) {
        fence = ''
      }
    } else if (ticks && !(ticks[1][0] === '\x60' && ticks[2].includes('\x60'))) {
      fence = ticks[1]
    } else {
      const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(raw)
      if (atx) {
        if (part.text) {
          parts.push(part)
        }
        const heading = normalize((atx[2] ?? '').replace(/[ \t]+#+$/, ''))
        part = { heading, depth: atx[1].length, text: '', owned: heading === 'my notes' }
      }
    }
    if (/<!--\s*loupist:user-owned\s*-->/i.test(line)) {
      part.owned = true
    }
    part.text += line
  }
  if (part.text) {
    parts.push(part)
  }
  let lock = Infinity
  for (const p of parts) {
    if (p.depth <= lock && lock > 0) {
      lock = Infinity
    }
    if (p.depth > lock) {
      p.owned = true
    } else if (p.owned) {
      lock = p.depth
    }
  }
  return parts
}

export function omitUserSections(body: string): string {
  return split(body)
    .filter((s) => !s.owned)
    .map((s) => s.text)
    .join('')
}

export function restoreUserSections(body: string, publicBody: string): string {
  const parts = split(body)
  const next = split(publicBody)
  if (next.some((s) => s.owned)) {
    throw new LoupistDomainError('user_owned_section_protected')
  }
  const hidden = parts.filter((s) => s.owned)
  if (!hidden.length) {
    return publicBody
  }
  const chunks = new Map<number, string[]>()
  const result: string[] = []
  let last = 0
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].owned) {
      continue
    }
    const start = i
    while (parts[i + 1]?.owned) {
      i++
    }
    const following = parts[i + 1]
    const target = following
      ? next.findIndex((s, j) => j >= last && s.heading === following.heading)
      : next.length
    last = target < 0 ? next.length : target
    const pending = chunks.get(last) ?? []
    pending.push(
      parts
        .slice(start, i + 1)
        .map((p) => p.text)
        .join('')
    )
    chunks.set(last, pending)
  }
  for (let i = 0; i <= next.length; i++) {
    if (chunks.has(i)) {
      if (result.length && !result.at(-1)?.endsWith('\n')) {
        result.push('\n')
      }
      result.push(chunks.get(i)!.join(''))
    }
    if (next[i]) {
      result.push(next[i].text)
    }
  }
  const merged = result.join('')
  const protectedText = (sections: Section[]) =>
    sections
      .filter((s) => s.owned)
      .map((s) => s.text)
      .join('')
  if (protectedText(split(merged)) !== protectedText(parts)) {
    throw new LoupistDomainError('user_owned_section_protected')
  }
  return merged
}
