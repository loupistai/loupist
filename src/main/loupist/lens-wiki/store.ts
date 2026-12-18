import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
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
import { checkDatabasePath } from '../sqlite-format'
import { commit, digest, directory, lensRoot, readFile, type FileTree } from './files'
import { ensureIndex } from './index'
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
  legacy?: string[]
}

const manifestFile = 'manifest.json'
const rulesFile = 'meta/rules.md'
const legacyFile = 'meta/legacy.jsonl'
const pageKinds = ['entity', 'theme', 'thesis', 'method', 'comparison', 'note']
const sidecars = ['meta/citations.json', 'meta/checks.json', 'meta/evolution.jsonl']
const historyFile = (id: string) => `meta/revisions/${digest(id)}.jsonl`
const suggestionFile = (id: string) => `meta/suggestions/${digest(id)}.json`

function readManifest(text: string | undefined) {
  if (text === undefined) {
    return { receipts: [], enabled: false, revision: 0, ruleHash: digest(''), hasContent: false }
  }
  return z
    .strictObject({
      format: z.literal('loupist.lens.v1'),
      receipts: z.array(z.string()),
      enabled: z.boolean(),
      revision: z.int().nonnegative(),
      ruleHash: z.string(),
      hasContent: z.boolean()
    })
    .parse(JSON.parse(text))
}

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
  if (action === 'hasContent') {
    return readManifest(readFile(join(root, manifestFile))).hasContent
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

function readTree(root: string, passive = false) {
  const tree: FileTree = new Map()
  const available = (path: string) => !passive || directory(join(root, path), false)
  const files = (path: string) => (available(path) ? readdirSync(join(root, path)).sort() : [])
  function load(path: string) {
    const text = readFile(join(root, path))
    if (text !== undefined) {
      tree.set(path, text)
    }
  }
  load(manifestFile)
  const meta = available('meta')
  for (const file of meta ? [rulesFile, legacyFile, ...sidecars] : []) {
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
  return tree
}

function entries(text: string) {
  return text
    .split('\n')
    .filter(Boolean)
    .map((row): unknown => JSON.parse(row))
}

function decode(tree: FileTree): LensLibrary {
  const manifest = readManifest(tree.get(manifestFile))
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
        throw new Error('invalid_lens_history')
      }
      revisions.push(...chain)
    }
    if (path.startsWith('meta/suggestions/')) {
      const item = lensSuggestion.parse(JSON.parse(text))
      if (suggestionFile(item.id) !== path) {
        throw new Error('invalid_lens_suggestion')
      }
      suggestions.push(item)
    }
  }
  for (const [path, text] of tree) {
    if (!path.startsWith('pages/')) {
      continue
    }
    const page = parsePage(text)
    if (`pages/${page.id}.md` !== path) {
      throw new Error('invalid_lens_page_path')
    }
    const head = revisions.findLast((p) => p.id === page.id)
    page.restricted = page.restricted || (head?.restricted ?? true)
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
    legacy: tree.get(legacyFile)?.split('\n').filter(Boolean),
    receipts: manifest.receipts
  }
}

const json = (item: unknown) => `${JSON.stringify(item)}\n`
function recordHeads(library: LensLibrary) {
  const heads = new Map(library.revisions.map((p) => [p.id, p]))
  for (const page of library.pages) {
    const previous = heads.get(page.id)
    if (isDeepStrictEqual(previous, page)) {
      continue
    }
    if (previous && page.revision <= previous.revision) {
      throw new Error('lens_revision_conflict')
    }
    library.revisions.push(lensPage.parse(page))
  }
}

function encode(library: LensLibrary, original: FileTree, observed: Map<string, LensPage>) {
  const tree: FileTree = new Map()
  const { rules } = library
  tree.set(
    manifestFile,
    json({
      format: 'loupist.lens.v1',
      receipts: library.receipts,
      enabled: rules.enabled,
      revision: rules.revision,
      ruleHash: digest(rules.body),
      hasContent:
        library.pages.some((p) => !p.archived && !p.restricted) || (rules.enabled && !!rules.body)
    })
  )
  tree.set(rulesFile, rules.body)
  if (library.legacy) {
    if (library.legacy.some((line) => /[\r\n]/.test(line))) {
      throw new Error('invalid_legacy_row')
    }
    tree.set(legacyFile, `${library.legacy.join('\n')}\n`)
  }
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

export function readLensSnapshot(root: string) {
  if (!lensRoot(root, false)) {
    return decode(new Map())
  }
  if (readFile(join(root, '.transaction.json')) !== undefined) {
    throw new Error('lens_file_changed')
  }
  return decode(readTree(root, true))
}

export function withLens<T>(
  root: string,
  fn: (library: LensLibrary, db: DatabaseSync) => T,
  beforeCommit?: () => void
): T {
  lensRoot(root)
  const directories = ['.local', 'pages', 'meta', 'meta/revisions', 'meta/suggestions']
  for (const path of [...directories, ...pageKinds.map((kind) => `pages/${kind}`)]) {
    directory(join(root, path))
  }
  const path = join(root, '.local', 'index.sqlite')
  checkDatabasePath(path)
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; BEGIN IMMEDIATE')
    commit(root)
    const original = readTree(root)
    const library = decode(original)
    recordHeads(library)
    const observed = new Map(library.revisions.map((p) => [p.id, p]))
    ensureIndex(db, library, original.get(sidecars[0]))
    const result = fn(library, db)
    recordHeads(library)
    const next = encode(library, original, observed)
    ensureIndex(db, library, next.get(sidecars[0]))
    beforeCommit?.()
    commit(root, original, next)
    db.exec('COMMIT')
    return result
  } finally {
    db.close()
  }
}
