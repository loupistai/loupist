import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { closeSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { lensAccess, type LensAccess } from './access'
import { verify } from '../../../shared/loupist/upgrade/compatibility'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { manifestFile, accessFile, readManifest, manifestText } from './probe'
import {
  citationSnapshot,
  evolutionEntry,
  lensPage,
  lensRules,
  lensSuggestion,
  pageId,
  type LensPage,
  type CitationSnapshot,
  type EvolutionEntry,
  type LensRules,
  type LensSuggestion
} from '../../../shared/loupist/lens-page'
import { lensCheck, type LensCheck } from '../../../shared/loupist/lens-wiki'
import { digest, directory, lensRoot, readFile, pageKinds, type FileTree } from './files'
import { formatPage, parsePage } from './markdown'

export type LensLibrary = {
  pages: LensPage[]
  citations: CitationSnapshot[]
  checks: LensCheck[]
  evolution: EvolutionEntry[]
  revisions: LensPage[]
  suggestions: LensSuggestion[]
  rules: LensRules
  receipts: string[]
  generation: number
  access?: LensAccess
}

const rulesFile = 'meta/rules.md'
const sidecars = ['meta/citations.json', 'meta/checks.json', 'meta/evolution.jsonl']
const historyFile = (id: string) => `meta/revisions/${digest(id)}.jsonl`
const suggestionFile = (id: string) => `meta/suggestions/${digest(id)}.json`

function rulesFrom(manifest: ReturnType<typeof readManifest>, text: string | undefined): LensRules {
  const body = text ?? ''
  const changed = manifest.ruleHash !== digest(body)
  return lensRules.parse({
    enabled: !changed && manifest.enabled,
    body,
    revision: manifest.revision + Number(changed)
  })
}

export function readRules(root: string) {
  if (!lensRoot(root, false) || !directory(join(root, 'meta'), false)) {
    return
  }
  if (readFile(join(root, '.transaction.json')) !== undefined) {
    return
  }
  return rulesFrom(
    readManifest(readFile(join(root, manifestFile))),
    readFile(join(root, rulesFile))
  )
}

export function lensExists(root: string, action: 'hasContent' | 'hasEnabledChecks') {
  if (!lensRoot(root, false)) {
    return false
  }
  const manifest = readManifest(readFile(join(root, manifestFile)))
  if (action === 'hasContent') {
    return manifest.hasContent
  }
  if (!directory(join(root, 'meta'), false)) {
    return false
  }
  const text = readFile(join(root, 'meta/checks.json'))
  return (
    !!text &&
    lensCheck
      .array()
      .parse(JSON.parse(text))
      .some((check) => check.enabled)
  )
}

export function visitFiles(root: string, load: (path: string) => void) {
  const available = (path: string) => directory(join(root, path), false)
  const files = (path: string) => (available(path) ? readdirSync(join(root, path)).sort() : [])
  load(manifestFile)
  const meta = available('meta')
  for (const file of meta ? [rulesFile, accessFile, ...sidecars] : []) {
    load(file)
  }
  for (const kind of available('pages') ? pageKinds : []) {
    for (const file of files(`pages/${kind}`)) {
      if (!file.endsWith('.md')) {
        continue
      }
      const id = pageId.parse(`${kind}/${file.slice(0, -3)}`)
      load(`pages/${id}.md`)
    }
  }
  for (const dir of meta ? ['meta/revisions', 'meta/suggestions'] : []) {
    for (const file of files(dir)) {
      if (/^[a-f0-9]{64}\.jsonl?$/.test(file)) {
        load(`${dir}/${file}`)
      }
    }
  }
}

// The last persisted row owns the revision and privacy flag even for externally edited Markdown.
function readHead(path: string) {
  const file = lstatSync(path)
  if (!file.isFile() || file.nlink !== 1) {
    throw new LoupistDomainError('unsafe_lens_file')
  }
  const fd = openSync(path, 'r')
  try {
    let offset = file.size
    const parts: Buffer[] = []
    while (offset > 0) {
      const block = Buffer.alloc(Math.min(offset, 16384))
      offset -= block.length
      if (readSync(fd, block, 0, block.length, offset) !== block.length) {
        throw new LoupistDomainError('lens_file_changed')
      }
      let end = block.length
      if (!parts.length) {
        while (end && block[end - 1] === 10) {
          end--
        }
        if (!end) {
          continue
        }
      }
      const at = block.lastIndexOf(10, end - 1)
      parts.unshift(block.subarray(at + 1, end))
      if (at !== -1) {
        break
      }
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts))
  } finally {
    closeSync(fd)
  }
}

export function readTree(root: string, history: boolean | string = true) {
  const tree: FileTree = new Map()
  visitFiles(root, (path) => {
    const headOnly =
      path.startsWith('meta/revisions/') &&
      history !== true &&
      (typeof history !== 'string' || path !== historyFile(history))
    let text = headOnly ? readHead(join(root, path)) : readFile(join(root, path))
    if (
      headOnly &&
      tree.has(accessFile) &&
      text &&
      isReservedLensId(lensPage.parse(JSON.parse(text)).id)
    ) {
      text = readFile(join(root, path))
    }
    if (text !== undefined) {
      tree.set(path, text)
    }
  })
  return tree
}

function entries(text: string) {
  return text
    .split('\n')
    .filter(Boolean)
    .map((row): unknown => JSON.parse(row))
}

export function decode(tree: FileTree): LensLibrary {
  verify(!tree.size || tree.has(manifestFile))
  const manifest = readManifest(tree.get(manifestFile))
  const access = tree.get(accessFile)
  verify(manifest.accessHash === (access === undefined ? undefined : digest(access)))
  const revisions: LensPage[] = []
  const pages: LensPage[] = []
  const suggestions: LensSuggestion[] = []
  for (const [path, text] of tree) {
    if (path.startsWith('meta/revisions/')) {
      const chain = lensPage.array().parse(entries(text))
      if (
        chain.some(
          (p, i) => historyFile(p.id) !== path || (i > 0 && p.revision <= chain[i - 1].revision)
        )
      ) {
        throw new LoupistDomainError('invalid_lens_history')
      }
      revisions.push(...chain)
    }
    if (path.startsWith('meta/suggestions/')) {
      const item = lensSuggestion.parse(JSON.parse(text))
      if (suggestionFile(item.id) !== path) {
        throw new LoupistDomainError('invalid_lens_suggestion')
      }
      suggestions.push(item)
    }
  }
  const heads = new Map(revisions.map((page) => [page.id, page]))
  for (const [path, text] of tree) {
    if (!path.startsWith('pages/')) {
      continue
    }
    const page = parsePage(text)
    if (`pages/${page.id}.md` !== path) {
      throw new LoupistDomainError('invalid_lens_page_path')
    }
    const head = heads.get(page.id)
    page.restricted = isReservedLensId(page.id) || page.restricted || (head?.restricted ?? true)
    if (
      head &&
      isDeepStrictEqual(head, {
        ...page,
        updatedAt: head.updatedAt,
        updatedBy: head.updatedBy,
        revision: head.revision
      })
    ) {
      pages.push(structuredClone(head))
      continue
    }
    page.revision = (head?.revision ?? 0) + 1
    page.updatedBy = 'user'
    page.updatedAt = new Date().toISOString()
    pages.push(page)
  }
  return {
    revisions,
    pages,
    suggestions,
    citations: citationSnapshot.array().parse(JSON.parse(tree.get(sidecars[0]) ?? '[]')),
    checks: lensCheck.array().parse(JSON.parse(tree.get(sidecars[1]) ?? '[]')),
    evolution: evolutionEntry.array().parse(entries(tree.get(sidecars[2]) ?? '')),
    rules: rulesFrom(manifest, tree.get(rulesFile)),
    generation: manifest.generation,
    access: access === undefined ? undefined : lensAccess.parse(JSON.parse(access)),
    receipts: manifest.receipts
  }
}

const json = (item: unknown) => `${JSON.stringify(item)}\n`
export function recordHeads(library: LensLibrary) {
  const heads = new Map(library.revisions.map((p) => [p.id, p]))
  for (const page of library.pages) {
    const previous = heads.get(page.id)
    if (isDeepStrictEqual(previous, page)) {
      continue
    }
    if (previous && page.revision <= previous.revision) {
      throw new LoupistDomainError('lens_revision_conflict')
    }
    library.revisions.push(lensPage.parse(page))
  }
}

export function encode(library: LensLibrary, original: FileTree, observed: Map<string, LensPage>) {
  const tree: FileTree = new Map()
  const { rules } = library
  const access = original.get(accessFile)
  if (access !== undefined) {
    tree.set(accessFile, access)
  }
  tree.set(
    manifestFile,
    manifestText(
      library.generation,
      {
        receipts: library.receipts,
        enabled: rules.enabled,
        revision: rules.revision,
        ruleHash: digest(rules.body),
        hasContent:
          library.pages.some((p) => !p.archived && !p.restricted) || (rules.enabled && !!rules.body)
      },
      access
    )
  )
  tree.set(rulesFile, rules.body)
  tree.set(sidecars[0], json(library.citations))
  tree.set(sidecars[1], json(library.checks))
  tree.set(sidecars[2], library.evolution.map(json).join(''))
  for (const page of library.pages) {
    const path = `pages/${page.id}.md`
    const old = original.get(path)
    if (old !== undefined && isDeepStrictEqual(page, observed.get(page.id))) {
      tree.set(path, old)
      continue
    }
    tree.set(path, formatPage(page))
  }
  for (const revision of library.revisions) {
    const path = historyFile(revision.id)
    tree.set(path, (tree.get(path) ?? '') + json(revision))
  }
  for (const suggestion of library.suggestions) {
    tree.set(suggestionFile(suggestion.id), json(suggestion))
  }
  return tree
}
