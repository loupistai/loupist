import { buildEdgeWrappedHttpLogicalLineCandidates } from './edge-wrapped-terminal-http-links'
import { buildHardWrappedHttpLogicalLineCandidates } from './hard-wrapped-terminal-http-links'
import { dedupeLogicalLines } from './terminal-link-logical-line-deduplication'
import { maskTerminalObjectLinks } from './terminal-loupist-link-tokens'
import { buildWrappedLogicalLine, type WrappedLogicalLine } from './wrapped-terminal-link-ranges'
import type { TerminalLinkBuffer } from './terminal-link-buffer'

export function hasHardWrappedRows(logicalLine: WrappedLogicalLine): boolean {
  return logicalLine.rows.slice(1).some((row) => !row.isWrapped)
}

export function buildTerminalHttpLogicalLines(
  buffer: TerminalLinkBuffer,
  bufferLineNumber: number
) {
  const nativeWrappedLogicalLine = buildWrappedLogicalLine(buffer, bufferLineNumber)
  // Guessed wraps start at the HTTP scheme and omit any enclosing object URL.
  const guesses = [
    ...buildHardWrappedHttpLogicalLineCandidates(buffer, bufferLineNumber),
    ...buildEdgeWrappedHttpLogicalLineCandidates(buffer, bufferLineNumber)
  ].filter(({ rows: [start] }) => {
    if (!start.isWrapped && !start.sourceText.includes('loupist:')) {
      return true
    }
    const original = buildWrappedLogicalLine(buffer, start.y + 1)
    const row = original?.rows.find((part) => part.y === start.y)
    if (!original || !row) {
      return false
    }
    const index = row.startIndex + row.columns.indexOf(start.columns[0])
    return maskTerminalObjectLinks(original.text)[index] !== ' '
  })
  return dedupeLogicalLines([
    ...(nativeWrappedLogicalLine && nativeWrappedLogicalLine.rows.length > 1
      ? [nativeWrappedLogicalLine]
      : []),
    ...guesses,
    ...(nativeWrappedLogicalLine && nativeWrappedLogicalLine.rows.length === 1
      ? [nativeWrappedLogicalLine]
      : [])
  ]).sort((left, right) => Number(hasHardWrappedRows(right)) - Number(hasHardWrappedRows(left)))
}
