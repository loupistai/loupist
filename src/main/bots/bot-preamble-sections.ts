import product from '../../shared/app-lifecycle/identity/loupist-product.json'

export const desktopOnly = { enabled: !product.hostedServicesEnabled }
export const hostedOnly = { enabled: product.hostedServicesEnabled }
export const mcpSetup = { enabled: true }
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
