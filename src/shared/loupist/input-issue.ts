import { z } from 'zod'

function firstIssue(issue?: z.core.$ZodIssue): z.core.$ZodIssue | undefined {
  if (issue?.code === 'invalid_union' && issue.errors.length) {
    const best = issue.errors.reduce((a, b) => (a.length <= b.length ? a : b))
    const nested = firstIssue(best[0])
    if (nested) {
      return { ...nested, path: [...issue.path, ...nested.path] }
    }
  }
  return issue
}

export function formatInputIssue(error: unknown) {
  const issue = error instanceof z.ZodError ? firstIssue(error.issues[0]) : undefined
  const path = issue?.path.join('.').slice(0, 256) || 'input'
  const params = issue?.code === 'custom' ? issue.params : undefined
  const expected =
    issue?.code === 'invalid_value'
      ? issue.values.map(String)
      : issue?.code === 'invalid_union' && 'options' in issue
        ? issue.options?.map(String)
        : undefined
  const reason = issue?.code ?? 'invalid_json'
  const text = expected
    ? `Expected one of ${expected.join(', ')}.`
    : (issue?.message ?? 'Provide one valid JSON object.')
  return {
    message: `${path}: ${text.slice(0, 512)}`,
    details: {
      path,
      reason,
      writes: 0,
      ...(expected && { expected }),
      ...(issue?.code === 'invalid_type' && { expected: issue.expected }),
      ...(issue?.code === 'too_small' && { minimum: Number(issue.minimum) }),
      ...(issue?.code === 'too_big' && { maximum: Number(issue.maximum) }),
      ...params
    }
  }
}

export function parseInput<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof z.ZodError || error instanceof SyntaxError)) {
      throw error
    }
    const { message, details } = formatInputIssue(error)
    throw Object.assign(new Error(message), { code: 'invalid_argument', data: details })
  }
}
