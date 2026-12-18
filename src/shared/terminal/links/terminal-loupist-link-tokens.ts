// Keep query, fragment and escape characters intact for the internal link validator.
export const TERMINAL_LOUPIST_TOKEN =
  /(?:^|[\s\p{Ps}\p{Pi}'"`<|])(loupist:[^\s\p{Pe}\p{Pf}"`<>|]*)/gu

// A rejected internal URL must not fall through to a local path such as chart/foo.
export function maskTerminalObjectLinks(text: string): string {
  return text.includes('loupist:')
    ? text.replace(TERMINAL_LOUPIST_TOKEN, (token) => ' '.repeat(token.length))
    : text
}
