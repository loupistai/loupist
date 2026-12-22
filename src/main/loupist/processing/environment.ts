import { readEnvironmentVariable } from '../../../shared/shell/launch/environment-overlay'

export function extractionVariables(env: Record<string, string>, keys: string[]) {
  const selected: Record<string, string> = {}
  for (const key of keys) {
    const value = readEnvironmentVariable(env, key)
    if (value) {
      selected[key] = value
    }
  }
  return selected
}
