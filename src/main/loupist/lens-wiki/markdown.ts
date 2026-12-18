import { diffLines } from 'diff'
import { parse, stringify } from 'yaml'
import { lensPage, type LensPage } from '../../../shared/loupist/lens-page'
import { normalize, split, omitUserSections } from '../../../shared/loupist/lens-sections'
export { omitUserSections, restoreUserSections } from '../../../shared/loupist/lens-sections'

export function parsePage(text: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!header) {
    throw new Error('missing_lens_frontmatter')
  }
  const data: unknown = parse(header[1], { maxAliasCount: 0 })
  if (typeof data !== 'object' || !data) {
    throw new Error('invalid_lens_frontmatter')
  }
  return lensPage.parse({ ...data, body: text.slice(header[0].length) })
}

export function formatPage({ body, ...metadata }: LensPage) {
  return `---\n${stringify(metadata, { lineWidth: 0 })}---\n${body}`
}

export type SectionPatch = {
  op: 'replace' | 'append' | 'remove'
  heading: string
  markdown?: string
}
export function patchSections(body: string, operations: SectionPatch[]): string {
  for (const op of operations) {
    const sections = split(body)
    const heading = normalize(op.heading)
    const matches = sections.filter((s) => s.heading === heading)
    if (matches.length > 1 || (!matches.length && op.op !== 'append')) {
      throw new Error('section_not_unique')
    }
    let text = op.markdown ?? ''
    if (op.op !== 'remove' && !text.trim()) {
      throw new Error('missing_section_text')
    }
    const match = matches[0]
    if (!match) {
      body += `${body && !body.endsWith('\n') ? '\n' : ''}## ${op.heading}\n${text}`
      continue
    }
    if (match !== sections.at(-1) && text && !text.endsWith('\n')) {
      text += '\n'
    }
    if (op.op === 'append') {
      match.text += (match.text.endsWith('\n') ? '' : '\n') + text
    }
    if (op.op === 'replace') {
      match.text = (match.depth ? `${match.text.split('\n')[0]}\n` : '') + text
    }
    if (op.op === 'remove') {
      match.text = ''
    }
    body = sections.map((s) => s.text).join('')
  }
  return body
}

export function mergeAppend(base: string, head: string, step: SectionPatch) {
  if (step.op !== 'append' || !step.markdown || split(step.markdown).some((part) => part.depth)) {
    return
  }
  const heading = normalize(step.heading)
  const matches = (body: string) => split(body).filter((s) => s.heading === heading)
  const [before] = matches(base)
  const [current, duplicate] = matches(head)
  if (duplicate || (before && !current)) {
    return
  }
  if (current) {
    const prefix = before?.text ?? `## ${step.heading}\n`
    const start = prefix.endsWith('\n') ? prefix : `${prefix}\n`
    if (!current.text.startsWith(start)) {
      return
    }
    const added = current.text.slice(start.length)
    const claim = step.markdown.endsWith('\n') ? step.markdown : `${step.markdown}\n`
    if (`\n${added}\n`.includes(`\n${claim}`)) {
      return head
    }
  }
  const next = patchSections(head, [step])
  return omitUserSections(next) === next ? next : undefined
}

type Edit = { start: number; end: number; text: string }
function edits(before: string, after: string) {
  const changes = diffLines(before, after, { maxEditLength: 4096 })
  if (!changes) {
    return
  }
  const result: Edit[] = []
  let cursor = 0
  for (const change of changes) {
    if (!change.added && !change.removed) {
      cursor += change.value.length
      continue
    }
    let edit = result.at(-1)
    if (!edit || edit.end !== cursor) {
      edit = { start: cursor, end: cursor, text: '' }
      result.push(edit)
    }
    if (change.removed) {
      cursor += change.value.length
      edit.end = cursor
    } else {
      edit.text += change.value
    }
  }
  return result
}

export function mergeText(base: string, head: string, incoming: string): string | undefined {
  if (base === head || head === incoming) {
    return incoming
  }
  if (base === incoming) {
    return head
  }
  const ours = edits(base, head)
  const theirs = edits(base, incoming)
  if (!ours || !theirs) {
    return
  }
  const changes = [...ours, ...theirs].sort((a, b) => a.start - b.start || a.end - b.end)
  let pos = 0
  let previous: Edit | undefined
  let text = ''
  for (const edit of changes) {
    if (
      previous?.start === edit.start &&
      previous.end === edit.end &&
      previous.text === edit.text
    ) {
      continue
    }
    if (edit.start < pos || (previous?.start === edit.start && previous.end === edit.end)) {
      return
    }
    text += base.slice(pos, edit.start) + edit.text
    pos = edit.end
    previous = edit
  }
  return text + base.slice(pos)
}

export function changesHumanText(
  history: { body: string; updatedBy: string }[],
  proposed: string
): boolean {
  const protectedLines = new Set<string>()
  const suppressed = new Set<string>()
  let previous = ''
  const lines = (s: string) => s.split('\n').map(normalize).filter(Boolean)
  for (const page of history) {
    const current = omitUserSections(page.body)
    if (page.updatedBy !== 'agent') {
      const edits = diffLines(previous, current, { maxEditLength: 4096, ignoreNewlineAtEof: true })
      if (!edits) {
        return true
      }
      for (const change of edits) {
        if (change.removed || change.added) {
          for (const line of lines(change.value)) {
            if (change.removed) {
              suppressed.add(line)
            } else {
              suppressed.delete(line)
              protectedLines.add(line)
            }
          }
        }
      }
    }
    previous = current
  }
  const changes = diffLines(previous, proposed, { maxEditLength: 4096, ignoreNewlineAtEof: true })
  if (!changes) {
    return true
  }
  return changes.some(
    (change) =>
      (change.removed || change.added) &&
      lines(change.value).some((line) => (change.removed ? protectedLines : suppressed).has(line))
  )
}
