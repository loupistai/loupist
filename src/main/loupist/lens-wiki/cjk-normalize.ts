import table from './cjk-t2s.json'

const hanRe = /\p{Script=Han}/u
let t2sMap: Map<string, string> | undefined

function getMap(): Map<string, string> {
  if (!t2sMap) {
    t2sMap = new Map()
    const tradChars = Array.from(table.trad)
    const simpChars = Array.from(table.simp)
    const len = Math.min(tradChars.length, simpChars.length)
    for (let i = 0; i < len; i++) {
      t2sMap.set(tradChars[i], simpChars[i])
    }
  }
  return t2sMap
}

export function toSimplifiedHan(text: string): string {
  if (!hanRe.test(text)) {
    return text
  }
  const map = getMap()
  let out = ''
  let changed = false
  for (const ch of text) {
    const mapped = map.get(ch)
    if (mapped) {
      out += mapped
      changed = true
    } else {
      out += ch
    }
  }
  return changed ? out : text
}
