// Shared Node-safe mirror of src/shared/i18n/product-copy.ts for localization scripts (raw Node 24 cannot follow extensionless TS imports).
const BRAND_COPY_TOKENS =
  /\{\{[^{}]*\}\}|https?:\/\/[^\s<>]+|\bORCA_[A-Z0-9_]+|\borca(?:_\w+|:\/\/|\.ya?ml|-[a-z]+-view)|\borca(?:-ide|-dev|-cli)?(?![\w-])|\b(?:Orcas?|ORCA|(?:Loupist )?AIE)\b/g

export function productCopy(text) {
  if (
    !/Orca|ORCA|orca|AIE|오르카/.test(text) ||
    /copyright|MIT license|upstream attribution/i.test(text)
  ) {
    return text
  }
  return text
    .replaceAll('오르카', 'Loupist')
    .replace(/\b([aA])n Orca\b/g, '$1 Loupist')
    .replace(BRAND_COPY_TOKENS, (token, offset, source) => {
      if (token.startsWith('orca') && (source[offset - 1] === '.' || source[offset - 1] === '/')) {
        return token
      }
      switch (token) {
        case 'Orcas':
          return 'Loupists'
        case 'Orca':
        case 'ORCA':
        case 'Loupist AIE':
        case 'AIE':
          return 'Loupist'
        case 'orca':
        case 'orca-ide':
          return 'loupist'
        case 'orca-dev':
          return 'loupist-dev'
        case 'orca-cli':
          return 'loupist-cli'
        default:
          return token
      }
    })
}

export function brandCatalogValues(node) {
  if (typeof node === 'string') {
    return productCopy(node)
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return node
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, brandCatalogValues(value)])
  )
}
