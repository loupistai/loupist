export function knowledgeAccessFailure(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error)).trim().toLowerCase()
  const code = message.split(/:\s*/).at(-1)
  if (code === 'disabled' || code === 'setup-required' || code === 'missing-binary') {
    return code
  }
  if (
    /denied|revoked|withdraw|page_not_found|disabled|\bunavailable\b|upgrade_required|newer_data|recovery_required|setup-required|missing-binary/.test(
      message
    )
  ) {
    return 'unavailable'
  }
  return undefined
}
