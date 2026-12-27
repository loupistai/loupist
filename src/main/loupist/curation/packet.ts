import { normalize, split } from '../../../shared/loupist/lens-sections'
import { excerptBody } from '../../../shared/loupist/research-recall-excerpt'
import { requireThat } from '../contract'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { patchSections } from '../lens-wiki/markdown'
import type { Passage, Topic, ProposalKind } from './provenance'
import { mentions, normalize as normalizeName } from '../../../shared/loupist/world-fields'

export function validSentence(text: string) {
  return (
    text.length <= 480 &&
    !/[\p{Cc}\p{Cf}<>[\]`#]/u.test(text) &&
    !/(?:https?:|www\.|[a-f0-9]{64})/i.test(text)
  )
}

export function namesSubjects(
  kind: ProposalKind,
  source: Pick<Passage, 'from' | 'to'>,
  text: string
) {
  const line = normalizeName(text)
  return (
    mentions(line, normalizeName(source.from)) &&
    (kind !== 'split_proposal' || mentions(line, normalizeName(source.to)))
  )
}

export function sourceWindows({ excerpt }: Passage) {
  const bytes = Buffer.byteLength(JSON.stringify(excerpt))
  if (excerpt.length <= 1200 && bytes <= 2400) {
    return [excerpt]
  }
  // Keep disjoint quotes separate so no sentence can bridge omitted text.
  let width = Math.min(600, Math.floor(excerpt.length / 2))
  for (;;) {
    const parts = [excerpt.slice(0, width).toWellFormed(), excerpt.slice(-width).toWellFormed()]
    if (Buffer.byteLength(JSON.stringify(parts)) <= 2400) {
      return parts
    }
    width = Math.floor(width * 0.75)
  }
}

export function reviewPacket(title: string, body: string, topic: Topic) {
  const sources = topic.evidence.map((source, handle) => {
    const { recordedAt, metric, supersedes, contested } = source
    const [excerpt, endExcerpt] = sourceWindows(source)
    return { handle, recordedAt, metric, supersedes, contested, excerpt, endExcerpt }
  })
  const query = topic.evidence
    .map((s) => [s.metric, s.title, s.excerpt.slice(0, 96)].join(' '))
    .join(' ')
  // Bound the serialized packet, including JSON escaping and multibyte scripts.
  const header = { task: topic.kind, title, revision: topic.revision, sources }
  const context = body.replace(/\[\^[a-zA-Z0-9_-]{1,96}\]/g, '')
  for (let size = 4096; size >= 512; size = Math.floor(size * 0.75)) {
    const packet = JSON.stringify({ ...header, body: excerptBody(context, size, query) })
    if (Buffer.byteLength(packet) <= 24576) {
      return packet
    }
  }
  throw new LoupistDomainError('frame_too_large')
}

export function integrateReview(
  body: string,
  lines: string[],
  heading?: string,
  retired?: { quote: string; id: string }
) {
  const update = lines.join('\n')
  if (!heading) {
    return body.trimEnd() ? `${body.trimEnd()}\n\n${update}\n` : `${update}\n`
  }
  const target = normalize(heading)
  const matches = split(body).filter((s) => s.depth && !s.owned && s.heading === target)
  requireThat(matches.length === 1, 'section_not_unique')
  const previous = matches[0].text.replace(/^[^\n]*\n?/, '')
  // Only retire the exact prior cited bullet. Leave edited prose and other sources alone.
  const rows = previous.split('\n')
  const old = retired && `- ${retired.quote} [^${retired.id}]`
  let markdown = `${update}\n${previous}`
  if (retired && old && !/^(?: {0,3})(?:~{3,}|`{3,})/m.test(previous)) {
    const at = rows.indexOf(old)
    if (at !== -1 && rows.lastIndexOf(old) === at) {
      rows[at] = `${update}\n  - ~~${retired.quote}~~ [^${retired.id}]`
      markdown = rows.join('\n')
    }
  }
  return patchSections(body, [{ op: 'replace', heading, markdown }])
}
