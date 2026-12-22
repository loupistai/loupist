import { fail, maxDepth, start, unsupported, type Position } from './diagnostic'
import { scriptSourceBytes } from './schema'

type TokenKind =
  | 'id'
  | 'number'
  | 'string'
  | 'color'
  | 'op'
  | 'newline'
  | 'indent'
  | 'dedent'
  | 'end'
export type Token = Position & { kind: TokenKind; text: string }

const reserved = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'toLocaleString',
  'propertyIsEnumerable'
])
const forbidden = new Set([
  ...reserved,
  'globalThis',
  'window',
  'document',
  'process',
  'fetch',
  'require',
  'import',
  'export',
  'module',
  'fs',
  'ipcRenderer',
  'self',
  'global',
  'class',
  'function',
  'this',
  'strategy',
  'table',
  'request',
  'box',
  'type',
  'array',
  'matrix',
  'library',
  'method',
  'alert',
  'last_bar_index'
])

export function validKey(key: string) {
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && !reserved.has(key)
}

function quoted(line: string, offset: number, at: Position): [string, number] {
  const delim = line[offset++]
  let result = ''
  while (offset < line.length) {
    const c = line[offset++]
    if (c === delim) {
      return [result, offset]
    }
    if (c === '\\') {
      const escape = line[offset++]
      if (escape !== delim && escape !== '\\' && escape !== '"' && escape !== "'") {
        fail(at, 'SYNTAX_ERROR', 'Escape only quotes or backslashes.')
      }
      result += escape
    } else {
      result += c
    }
  }
  return fail(at, 'SYNTAX_ERROR', 'Close the quoted text on this line.')
}

export function lex(source: string): Token[] {
  if (
    typeof source !== 'string' ||
    source.length > scriptSourceBytes ||
    new TextEncoder().encode(source).length > scriptSourceBytes
  ) {
    fail(start, 'LIMIT_EXCEEDED', 'Chart Script is limited to 128 KiB.')
  }
  const result: Token[] = []
  const indents = [0]
  const stack: string[] = []
  const token =
    /[A-Za-z_]\w*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|#[A-Fa-f0-9]+|:=|=>|==|!=|<=|>=|[()+\-*/%[\]<>.,=:?]/y
  const lines = source.split(/\r\n?|\n/)
  const push = (pos: Position, kind: TokenKind, text = '') => {
    if (result.length >= 4096) {
      fail(pos, 'LIMIT_EXCEEDED', 'Use at most 4096 tokens.')
    }
    result.push({ ...pos, kind, text })
  }
  for (const [i, line] of lines.entries()) {
    let j = 0
    let width = 0
    while (line[j] === ' ' || line[j] === '\t') {
      width += line[j++] === '\t' ? 4 : 1
    }
    if (j === line.length || line.startsWith('//', j)) {
      continue
    }
    if (!stack.length) {
      const pos = { line: i + 1, col: j + 1 }
      if (width > (indents.at(-1) ?? 0)) {
        if (indents.length >= maxDepth) {
          fail(pos, 'LIMIT_EXCEEDED', 'Reduce block nesting.')
        }
        indents.push(width)
        push(pos, 'indent')
      } else {
        while (width < (indents.at(-1) ?? 0)) {
          indents.pop()
          push(pos, 'dedent')
        }
        if (width !== (indents.at(-1) ?? 0)) {
          fail(pos, 'SYNTAX_ERROR', 'Align this line with a preceding block.')
        }
      }
    }
    while (j < line.length && !line.startsWith('//', j)) {
      const c = line[j]
      if (c === ' ' || c === '\t') {
        j++
        continue
      }
      const at = { line: i + 1, col: j + 1 }
      if (c === '"' || c === "'") {
        const [text, end] = quoted(line, j, at)
        if (text.length > 1024 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) {
          fail(at, 'LIMIT_EXCEEDED', 'Use at most 1024 printable characters.')
        }
        push(at, 'string', text)
        j = end
        continue
      }
      token.lastIndex = j
      const text = token.exec(line)?.[0]
      if (!text) {
        unsupported(at, 'this character')
      }
      j += text.length
      if (c === '#') {
        if (text.length !== 7 && text.length !== 9) {
          fail(at, 'SYNTAX_ERROR', 'Use #RRGGBB or #RRGGBBAA for a color.')
        }
        push(at, 'color', text)
      } else if (/[a-zA-Z_]/.test(c)) {
        if (text.length > 64) {
          fail(at, 'LIMIT_EXCEEDED', 'Use at most 64 characters in a name.')
        }
        if (forbidden.has(text) || text.startsWith('__')) {
          if (text === 'request') {
            fail(
              at,
              'UNSUPPORTED_FEATURE',
              'Use data from this chart. Requests for other symbols or intervals are unavailable.'
            )
          }
          if (text === 'strategy') {
            fail(
              at,
              'UNSUPPORTED_FEATURE',
              'Use signal() to record timestamps. Studies cannot place orders.'
            )
          }
          unsupported(at, text)
        }
        push(at, 'id', text)
      } else if (/^[\d.]/.test(text) && text !== '.') {
        if (!Number.isFinite(Number(text))) {
          fail(at, 'TYPE_ERROR', 'Use a finite number.')
        }
        push(at, 'number', text)
      } else {
        if (c === '(' || c === '[') {
          if (stack.length >= maxDepth) {
            fail(at, 'LIMIT_EXCEEDED', 'Reduce expression nesting.')
          }
          stack.push(c)
        } else if (c === ')' || c === ']') {
          if (stack.pop() !== (c === ')' ? '(' : '[')) {
            fail(at, 'SYNTAX_ERROR', 'Mismatched closing bracket.')
          }
        }
        push(at, 'op', text)
      }
    }
    if (!stack.length) {
      push({ line: i + 1, col: j + 1 }, 'newline')
    }
  }
  const end = { line: lines.length, col: (lines.at(-1)?.length ?? 0) + 1 }
  if (stack.length) {
    fail(end, 'SYNTAX_ERROR', 'Close the bracket or parenthesis.')
  }
  while (indents.length > 1) {
    indents.pop()
    push(end, 'dedent')
  }
  push(end, 'end')
  return result
}
