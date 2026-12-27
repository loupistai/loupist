import { deepStrictEqual } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { findDroppedReleasedDigests } from '../../skills/bundle-generation/generate-skill-bundle-manifest.mjs'

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '../../../..')
const DEFAULT_MANIFEST_PATH = 'config/loupist-upstream-manifest.json'
const TEST_FILE_RE = /\.(?:test|spec|fixture|test-fixture)\./

function runGit(root, ...args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  }).trimEnd()
}

function resolveCommit(root, ref) {
  if (!ref || ref.startsWith('-')) {
    throw new Error('Specify a valid commit or ref.')
  }
  return runGit(root, 'rev-parse', '--verify', `${ref}^{commit}`)
}

function changedPaths(root, from, to, diffFilter) {
  const args = ['diff', '--name-only', '--no-renames', '-z']
  if (diffFilter) {
    args.push(`--diff-filter=${diffFilter}`)
  }
  args.push(from, to, '--')
  return runGit(root, ...args)
    .split('\0')
    .filter(Boolean)
}

export function loadManifest(root = DEFAULT_ROOT, manifestPath = DEFAULT_MANIFEST_PATH) {
  const fullPath = path.join(root, manifestPath)
  return JSON.parse(readFileSync(fullPath, 'utf8'))
}

function matchesPrefix(filePath, prefixes) {
  return prefixes.some(
    (prefix) =>
      filePath === prefix || filePath.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
  )
}

function isBrandOnlyCandidate(root, ancestor, base, filePath) {
  if (!/\.(?:[cm]?[jt]sx?|json|md|txt|rs|sh|yml|yaml)$/.test(filePath)) {
    return false
  }
  try {
    const ancestorBlob = runGit(root, 'show', `${ancestor}:${filePath}`)
    const baseBlob = runGit(root, 'show', `${base}:${filePath}`)
    const reversed = baseBlob
      .replace(/Loupist/g, 'Orca')
      .replace(/loupist/g, 'orca')
      .replace(/LOUPIST/g, 'ORCA')
    return reversed === ancestorBlob
  } catch {
    return false
  }
}

export function simulateMergeTreeConflicts(root, base, upstream) {
  let output = ''
  let exitCode = 0
  try {
    output = execFileSync('git', ['merge-tree', '--write-tree', '--messages', base, upstream], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    })
  } catch (error) {
    exitCode = typeof error.status === 'number' ? error.status : 1
    output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`
  }
  const contentConflicts = []
  const treeConflicts = []
  for (const line of output.split('\n')) {
    if (!line.startsWith('CONFLICT ')) {
      continue
    }
    const contentMatch = /^CONFLICT \(content\): Merge conflict in (.+)$/.exec(line)
    if (contentMatch) {
      contentConflicts.push(contentMatch[1])
      continue
    }
    const treeMatch = /^CONFLICT \(([^)]+)\): (.+?) (?:deleted|renamed|added) in/.exec(line)
    treeConflicts.push({
      type: treeMatch?.[1] ?? 'tree',
      file: treeMatch?.[2] ?? line,
      raw: line
    })
  }
  return {
    clean: exitCode === 0 && contentConflicts.length === 0 && treeConflicts.length === 0,
    hardConflicts: contentConflicts.length + treeConflicts.length,
    contentConflicts,
    treeConflicts
  }
}

function classifyPath(root, ancestor, base, filePath, manifest, seamBudgetPaths) {
  if (matchesPrefix(filePath, manifest.protectedPaths ?? [])) {
    return 'PROTECTED_FORK_OWNED'
  }
  if (matchesPrefix(filePath, manifest.intentionalDeletions ?? [])) {
    return 'INTENTIONAL_DELETION'
  }
  if (matchesPrefix(filePath, manifest.generatedArtifacts ?? [])) {
    return 'GENERATED_ARTIFACT'
  }
  if (matchesPrefix(filePath, manifest.disabledSubsystems ?? [])) {
    return 'DISABLED_SUBSYSTEM'
  }
  // Triage hint only: never auto-revert without verifying runtime branding and protocol safety.
  if (isBrandOnlyCandidate(root, ancestor, base, filePath)) {
    return 'BRAND_ONLY_CANDIDATE'
  }
  if (seamBudgetPaths.has(filePath)) {
    return 'THIN_SEAM_OVERLAP'
  }
  return 'FUNCTIONAL_OVERLAP'
}

export function classifyUpstreamDiff(root, base, upstream, manifest = loadManifest(root)) {
  const ancestor = runGit(root, 'merge-base', base, upstream)
  const localPaths = new Set(changedPaths(root, ancestor, base))
  const incomingPaths = changedPaths(root, ancestor, upstream)
  const addedPaths = changedPaths(root, ancestor, upstream, 'A')
  const overlapPaths = incomingPaths.filter((filePath) => localPaths.has(filePath))
  const mergeTree = simulateMergeTreeConflicts(root, base, upstream)
  const seamBudgetPaths = new Set(Object.keys(manifest.seamBudgets ?? {}))
  const highRiskRes = (manifest.highRiskNewUpstreamPatterns ?? []).map(
    (pattern) => new RegExp(pattern)
  )

  const buckets = {
    PROTECTED_FORK_OWNED: [],
    INTENTIONAL_DELETION: [],
    GENERATED_ARTIFACT: [],
    DISABLED_SUBSYSTEM: [],
    BRAND_ONLY_CANDIDATE: [],
    THIN_SEAM_OVERLAP: [],
    FUNCTIONAL_OVERLAP: [],
    NEW_HIGH_RISK_UPSTREAM: []
  }

  for (const filePath of overlapPaths) {
    const bucket = classifyPath(root, ancestor, base, filePath, manifest, seamBudgetPaths)
    buckets[bucket].push(filePath)
  }

  const conflictFiles = new Set([
    ...mergeTree.contentConflicts,
    ...mergeTree.treeConflicts.map((entry) => entry.file)
  ])
  const conflictBuckets = {}
  for (const [name, list] of Object.entries(buckets)) {
    if (name === 'NEW_HIGH_RISK_UPSTREAM') {
      continue
    }
    const hits = list.filter((filePath) => conflictFiles.has(filePath))
    if (hits.length > 0) {
      conflictBuckets[name] = hits
    }
  }

  for (const filePath of addedPaths) {
    if (TEST_FILE_RE.test(filePath)) {
      continue
    }
    if (highRiskRes.some((re) => re.test(filePath))) {
      buckets.NEW_HIGH_RISK_UPSTREAM.push(filePath)
    }
  }

  return {
    base,
    upstream,
    ancestor,
    incomingCommits: Number(runGit(root, 'rev-list', '--count', `${base}..${upstream}`)),
    incomingPaths: incomingPaths.length,
    overlapPaths,
    addedPaths: addedPaths.length,
    mergeTree,
    buckets,
    conflictBuckets
  }
}

export function verifyAppendOnlyDigests(root, base, appendOnlyFiles = []) {
  const violations = []
  for (const relPath of appendOnlyFiles) {
    let baseText
    try {
      baseText = runGit(root, 'show', `${base}:${relPath}`)
    } catch {
      continue
    }
    const baseData = JSON.parse(baseText)
    const variants = [
      [
        'staged',
        (() => {
          try {
            return runGit(root, 'show', `:${relPath}`)
          } catch {
            return null
          }
        })()
      ]
    ]
    const workingPath = path.join(root, relPath)
    variants.push(['working', existsSync(workingPath) ? readFileSync(workingPath, 'utf8') : null])

    for (const [label, text] of variants) {
      if (text === null) {
        violations.push(`${relPath} (${label}): file missing`)
        continue
      }
      const nextData = JSON.parse(text)
      if (Array.isArray(baseData)) {
        if (!Array.isArray(nextData)) {
          violations.push(`${relPath} (${label}): expected JSON array`)
          continue
        }
        const nextSet = new Set(nextData.map((entry) => JSON.stringify(entry)))
        for (const entry of baseData) {
          if (!nextSet.has(JSON.stringify(entry))) {
            violations.push(
              `${relPath} (${label}): removed or altered entry ${JSON.stringify(entry)}`
            )
          }
        }
      } else if (baseData && typeof baseData === 'object') {
        if (!nextData || typeof nextData !== 'object' || Array.isArray(nextData)) {
          violations.push(`${relPath} (${label}): expected JSON object`)
          continue
        }
        for (const [key, value] of Object.entries(baseData)) {
          if (!Object.hasOwn(nextData, key)) {
            violations.push(`${relPath} (${label}): removed released digest key "${key}"`)
          } else if (
            relPath === 'resources/skills/released-digests.json' &&
            baseData.schemaVersion === 1 &&
            key === 'skills'
          ) {
            const skills = nextData.skills
            if (
              !skills ||
              typeof skills !== 'object' ||
              Array.isArray(skills) ||
              !Object.values(skills).every(
                (digests) =>
                  Array.isArray(digests) &&
                  digests.every(
                    (digest) => typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest)
                  )
              )
            ) {
              violations.push(`${relPath} (${label}): invalid skill digest ledger`)
              continue
            }
            for (const dropped of findDroppedReleasedDigests(baseData, nextData)) {
              violations.push(
                `${relPath} (${label}): removed or altered released digest ${dropped}`
              )
            }
          } else if (JSON.stringify(nextData[key]) !== JSON.stringify(value)) {
            violations.push(`${relPath} (${label}): modified released digest key "${key}"`)
          }
        }
      }
    }
  }
  return violations
}

function countDiffChangedLines(root, from, to, filePath) {
  let diff = ''
  try {
    diff = runGit(root, 'diff', '--no-renames', '-U0', from, to, '--', filePath)
  } catch {
    return 0
  }
  let count = 0
  for (const line of diff.split('\n')) {
    if (
      (line.startsWith('+') && !line.startsWith('+++')) ||
      (line.startsWith('-') && !line.startsWith('---'))
    ) {
      count++
    }
  }
  return count
}

export function evaluateSeamBudgets(root, ancestor, target, seamBudgets = {}) {
  const results = []
  for (const [filePath, maxLines] of Object.entries(seamBudgets)) {
    const changedLines = countDiffChangedLines(root, ancestor, target, filePath)
    results.push({
      file: filePath,
      changedLines,
      maxLines,
      ok: changedLines <= maxLines
    })
  }
  return results
}

function walkSourceFiles(dir) {
  if (!existsSync(dir)) {
    return []
  }
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkSourceFiles(full))
    } else if (/\.(?:[cm]?[jt]sx?|json)$/.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

export function scanUpstreamLeaks(root, leakConfig = { roots: [], patterns: [], allowlist: [] }) {
  const violations = []
  const allowlist = new Set(leakConfig.allowlist ?? [])
  const patterns = (leakConfig.patterns ?? []).map((entry) => ({
    id: entry.id,
    regex: new RegExp(entry.regex, 'g')
  }))
  for (const scanRoot of leakConfig.roots ?? []) {
    for (const filePath of walkSourceFiles(path.join(root, scanRoot))) {
      const relPath = path.relative(root, filePath).split(path.sep).join('/')
      if (allowlist.has(relPath)) {
        continue
      }
      const source = readFileSync(filePath, 'utf8')
      for (const pattern of patterns) {
        pattern.regex.lastIndex = 0
        let match
        while ((match = pattern.regex.exec(source)) !== null) {
          const line = source.slice(0, match.index).split('\n').length
          violations.push({ file: relPath, line, pattern: pattern.id, match: match[0] })
        }
      }
    }
  }
  return violations
}

export function verifyMergeState(root, base, upstream, manifest = loadManifest(root)) {
  const head = resolveCommit(root, 'HEAD')
  if (runGit(root, 'merge-base', head, upstream) !== upstream) {
    deepStrictEqual(
      resolveCommit(root, 'MERGE_HEAD'),
      upstream,
      'The planned upstream commit is not being merged.'
    )
  }
  deepStrictEqual(runGit(root, 'ls-files', '-u'), '', 'Resolve and stage all conflicts first.')

  const protectedPaths = manifest.protectedPaths ?? []
  const staged = runGit(root, 'diff', '--cached', '--name-only', base, '--', ...protectedPaths)
  const changed = runGit(root, 'diff', '--name-only', base, '--', ...protectedPaths)
  const added = runGit(root, 'ls-files', '--others', '--exclude-standard', '--', ...protectedPaths)
  if (staged || changed || added) {
    throw new Error(
      `Review changes to fork-owned files before continuing:\n${staged}\n${changed}\n${added}`
    )
  }

  const digestViolations = verifyAppendOnlyDigests(root, base, manifest.appendOnlyFiles ?? [])
  if (digestViolations.length > 0) {
    throw new Error(`Append-only digest check failed:\n${digestViolations.join('\n')}`)
  }

  deepStrictEqual(
    runGit(root, 'diff', '--name-only', '--', 'config/electron-builder.config.cjs'),
    '',
    'Stage the desktop builder configuration before verifying.'
  )
  const previous = JSON.parse(runGit(root, 'show', `${base}:package.json`))
  const index = JSON.parse(runGit(root, 'show', ':package.json'))
  const current = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  for (const field of manifest.protectedPackageFields ?? []) {
    deepStrictEqual(index[field], previous[field], `Changed staged package.json field: ${field}`)
    deepStrictEqual(current[field], previous[field], `Changed package.json field: ${field}`)
  }

  const require = createRequire(import.meta.url)
  const product = require(path.join(root, 'src/shared/app-lifecycle/identity/loupist-product.json'))
  const builder = require(path.join(root, 'config/electron-builder.config.cjs'))
  deepStrictEqual(builder.appId, product.id, 'Changed desktop app ID.')
  deepStrictEqual(builder.productName, product.nativeName, 'Changed desktop product name.')
  const macId = process.env.LOUPIST_MAC_SIGN === 'developer-id' ? product.id : `${product.id}.local`
  deepStrictEqual(builder.mac.appId, macId, 'Changed macOS app ID.')
  for (const platform of ['win', 'linux']) {
    deepStrictEqual(
      builder[platform].appId ?? builder.appId,
      product.id,
      `Changed ${platform} app ID.`
    )
  }
  deepStrictEqual(builder.linux.executableName, product.slug, 'Changed Linux executable name.')
  deepStrictEqual(
    builder.win.executableName,
    product.nativeName,
    'Changed Windows executable name.'
  )
  deepStrictEqual(builder.publish, null, 'Desktop publishing must stay disabled.')
  for (const [section, settings] of Object.entries(builder)) {
    deepStrictEqual(settings?.publish ?? null, null, `Unexpected ${section} publisher.`)
  }

  const requiredResources = manifest.requiredExtraResources ?? []
  const builderSources = [
    ...(Array.isArray(builder.extraResources) ? builder.extraResources : []),
    ...(Array.isArray(builder.mac?.extraResources) ? builder.mac.extraResources : []),
    ...(Array.isArray(builder.win?.extraResources) ? builder.win.extraResources : []),
    ...(Array.isArray(builder.linux?.extraResources) ? builder.linux.extraResources : [])
  ]
  for (const target of requiredResources) {
    const found = builderSources.some(
      (entry) => entry && typeof entry === 'object' && entry.to === target
    )
    if (!found) {
      throw new Error(`Missing required extraResources entry in electron-builder config: ${target}`)
    }
  }

  const leaks = scanUpstreamLeaks(root, manifest.upstreamLeakScan)
  if (leaks.length > 0) {
    throw new Error(
      `Upstream leak scan failed:\n${leaks.map((l) => `  ${l.file}:${l.line} [${l.pattern}] ${l.match}`).join('\n')}`
    )
  }

  const ancestor = runGit(root, 'merge-base', base, upstream)
  const seamResults = evaluateSeamBudgets(root, ancestor, head, manifest.seamBudgets)
  const overBudget = seamResults.filter((entry) => !entry.ok)
  if (overBudget.length > 0) {
    throw new Error(
      `Seam budget exceeded:\n${overBudget.map((s) => `  ${s.file}: ${s.changedLines} > ${s.maxLines}`).join('\n')}`
    )
  }

  console.log(
    `Verified ${current.productName} ${current.version} identity, icons, license, CLI names, workflows, append-only digests, resources, leak scan and desktop packaging.`
  )
}

function formatClassificationReport(report, seamResults, leaks) {
  const lines = [
    `--base=${report.base} --upstream=${report.upstream}`,
    `Common ancestor ${report.ancestor}`,
    `${report.incomingCommits} incoming commits, ${report.incomingPaths} incoming paths (${report.addedPaths} added), ${report.overlapPaths.length} changed on both sides.`,
    `Simulated merge-tree hard conflicts: ${report.mergeTree.hardConflicts} (${report.mergeTree.contentConflicts.length} content, ${report.mergeTree.treeConflicts.length} tree).`,
    '',
    'Overlap classification:'
  ]
  for (const [bucket, files] of Object.entries(report.buckets)) {
    const conflicts = report.conflictBuckets[bucket]?.length ?? 0
    const suffix = bucket === 'NEW_HIGH_RISK_UPSTREAM' ? '' : ` (${conflicts} conflicting)`
    lines.push(`  ${bucket}: ${files.length}${suffix}`)
  }
  if (report.buckets.NEW_HIGH_RISK_UPSTREAM.length > 0) {
    lines.push('', 'NEW_HIGH_RISK_UPSTREAM:')
    for (const filePath of report.buckets.NEW_HIGH_RISK_UPSTREAM) {
      lines.push(`  ${filePath}`)
    }
  }
  if (report.buckets.BRAND_ONLY_CANDIDATE.length > 0) {
    lines.push(
      '',
      'BRAND_ONLY_CANDIDATE (triage hint only; never auto-revert without runtime/protocol audit):'
    )
    for (const filePath of report.buckets.BRAND_ONLY_CANDIDATE) {
      lines.push(`  ${filePath}`)
    }
  }
  lines.push('', 'Seam budgets:')
  for (const entry of seamResults) {
    lines.push(
      `  [${entry.ok ? 'PASS' : 'OVER'}] ${entry.file}: ${entry.changedLines}/${entry.maxLines} changed lines`
    )
  }
  lines.push(
    '',
    `Upstream leak scan: ${leaks.length === 0 ? 'PASS (0 hits)' : `FAIL (${leaks.length} hits)`}`
  )
  for (const leak of leaks) {
    lines.push(`  ${leak.file}:${leak.line} [${leak.pattern}] ${leak.match}`)
  }
  return lines.join('\n')
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      upstream: { type: 'string' },
      verify: { type: 'boolean' },
      classify: { type: 'boolean' },
      json: { type: 'boolean' },
      manifest: { type: 'string' }
    }
  })
  if (values.verify && (!values.base || !values.upstream)) {
    throw new Error('Use --verify with the --base and --upstream commits printed before merging.')
  }
  const root = DEFAULT_ROOT
  const manifest = loadManifest(root, values.manifest ?? DEFAULT_MANIFEST_PATH)
  const base = resolveCommit(root, values.base ?? 'HEAD')
  const target = resolveCommit(root, values.upstream ?? 'refs/remotes/upstream/main')
  const shared = runGit(root, 'merge-base', base, target)
  deepStrictEqual(
    runGit(root, 'merge-base', base, 'HEAD'),
    base,
    'Base is not an ancestor of HEAD.'
  )
  if (values.verify) {
    verifyMergeState(root, base, target, manifest)
    return
  }
  if (values.classify || values.json) {
    const report = classifyUpstreamDiff(root, base, target, manifest)
    const seamResults = evaluateSeamBudgets(root, shared, base, manifest.seamBudgets)
    const leaks = scanUpstreamLeaks(root, manifest.upstreamLeakScan)
    if (values.json) {
      console.log(
        JSON.stringify({ ...report, seamBudgets: seamResults, upstreamLeaks: leaks }, null, 2)
      )
      return
    }
    console.log(formatClassificationReport(report, seamResults, leaks))
    return
  }
  const local = new Set(changedPaths(root, shared, base))
  const incoming = changedPaths(root, shared, target)
  const overlap = incoming.filter((filePath) => local.has(filePath))
  console.log(`--base=${base} --upstream=${target}`)
  console.log(`Common ancestor ${shared}`)
  console.log(
    `${runGit(root, 'rev-list', '--count', `${base}..${target}`)} incoming commits, ${incoming.length} paths, ${overlap.length} changed on both sides.`
  )
  console.log(overlap.join('\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
