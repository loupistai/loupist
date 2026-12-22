import type { ScriptDiagnostic } from './contracts'

export type Position = { line: number; col: number }
export const start = { line: 1, col: 1 }

type Fault =
  | 'UNSUPPORTED_FEATURE'
  | 'SYNTAX_ERROR'
  | 'TYPE_ERROR'
  | 'INVALID_INPUT'
  | 'LIMIT_EXCEEDED'
  | 'GAS_LIMIT'
  | 'RUNTIME_ERROR'

class ScriptError extends Error {
  constructor(readonly diagnostic: ScriptDiagnostic) {
    super(`${diagnostic.code} at ${diagnostic.line}:${diagnostic.col} · ${diagnostic.message}`)
  }
}

export function fail(at: Position, code: Fault, message: string): never {
  throw new ScriptError({ line: at.line, col: at.col, code, message })
}

export function unsupported(at: Position, feature: string): never {
  return fail(at, 'UNSUPPORTED_FEATURE', `Chart Script does not support ${feature}.`)
}

export function scriptDiagnostic(error: unknown): ScriptDiagnostic {
  return error instanceof ScriptError
    ? error.diagnostic
    : { ...start, code: 'RUNTIME_ERROR', message: 'Unable to run Chart Script.' }
}

export const maxLookback = 10_000
export const maxDepth = 48
