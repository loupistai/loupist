export type Issuer = [id: string, lei: string, names: string[], listings: [string, string][]]
export const issuerKey = (s: string) =>
  s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

export function strongTerm(row: Issuer, term: string) {
  return (
    term === issuerKey(row[0]) ||
    term === issuerKey(row[1]) ||
    term.includes(':') ||
    (row[3].length === 1 && term.length >= 4) ||
    row[2].some((name) => issuerKey(name) === term)
  )
}
