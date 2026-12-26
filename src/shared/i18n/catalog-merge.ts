function isPlainCatalogObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Non-mutating recursive merge of an upstream locale catalog with a fork overlay; overlay leaves win. */
export function mergeLocaleCatalogs(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(overlay)) {
    const existing = merged[key]
    merged[key] =
      isPlainCatalogObject(existing) && isPlainCatalogObject(value)
        ? mergeLocaleCatalogs(existing, value)
        : value
  }
  return merged
}
