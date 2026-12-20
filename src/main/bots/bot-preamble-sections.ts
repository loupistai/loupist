import { isolatedDesktop, macLocalQa } from '../startup/mac-local-build'

export const desktopOnly = { enabled: isolatedDesktop }
export const hostedOnly = { enabled: !isolatedDesktop }
export const mcpSetup = { enabled: !macLocalQa }
export const allHosts = { enabled: true }

// A tag applies up to the next tag, keeping the prompt lines in their original order.
export function preambleLines(lines: (string | { enabled: boolean })[]): string[] {
  let enabled = true
  return lines.filter((line): line is string => {
    if (typeof line === 'string') {
      return enabled
    }
    enabled = line.enabled
    return false
  })
}
