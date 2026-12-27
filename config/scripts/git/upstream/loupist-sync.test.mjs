import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyUpstreamDiff,
  evaluateSeamBudgets,
  scanUpstreamLeaks,
  simulateMergeTreeConflicts,
  verifyAppendOnlyDigests
} from './loupist-sync.mjs'

const tempDirs = []

function createTempRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'loupist-sync-test-'))
  tempDirs.push(dir)
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@loupist.local')
  git(dir, 'config', 'user.name', 'Loupist Test')
  return dir
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function write(dir, relPath, content) {
  const full = path.join(dir, relPath)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('loupist-sync', () => {
  it('detects NEW_HIGH_RISK_UPSTREAM files and content/tree conflicts via merge-tree', () => {
    const dir = createTempRepo()
    write(dir, 'src/shared.ts', 'line1\nline2\n')
    write(dir, 'src/old.ts', 'export const old = 1\n')
    write(dir, 'src/brand.ts', 'export const label = "Orca"\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'ancestor')
    const ancestor = git(dir, 'rev-parse', 'HEAD')

    git(dir, 'checkout', '-b', 'upstream', ancestor)
    write(dir, 'src/shared.ts', 'upstream1\nline2\n')
    write(dir, 'src/old.ts', 'export const old = 2\n')
    write(dir, 'native/windows-power/addon.cc', '// new native file\n')
    write(dir, 'src/main/startup/new-launcher.ts', 'export {}\n')
    write(dir, 'src/main/startup/new-launcher.test.ts', 'export {}\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'upstream')
    const upstream = git(dir, 'rev-parse', 'HEAD')

    git(dir, 'checkout', '-b', 'fork', ancestor)
    write(dir, 'src/shared.ts', 'fork1\nline2\n')
    git(dir, 'rm', 'src/old.ts')
    write(dir, 'src/brand.ts', 'export const label = "Loupist"\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'fork')
    const fork = git(dir, 'rev-parse', 'HEAD')

    const mergeTree = simulateMergeTreeConflicts(dir, fork, upstream)
    expect(mergeTree.clean).toBe(false)
    expect(mergeTree.contentConflicts).toEqual(['src/shared.ts'])
    expect(mergeTree.treeConflicts.map((c) => c.file)).toEqual(['src/old.ts'])

    const manifest = {
      protectedPaths: [],
      intentionalDeletions: [],
      generatedArtifacts: [],
      disabledSubsystems: [],
      highRiskNewUpstreamPatterns: ['^native/', '^src/main/startup/'],
      seamBudgets: { 'src/shared.ts': 2 }
    }
    const report = classifyUpstreamDiff(dir, fork, upstream, manifest)
    expect(report.buckets.NEW_HIGH_RISK_UPSTREAM).toEqual([
      'native/windows-power/addon.cc',
      'src/main/startup/new-launcher.ts'
    ])
    expect(report.buckets.THIN_SEAM_OVERLAP).toEqual(['src/shared.ts'])
    expect(report.conflictBuckets.THIN_SEAM_OVERLAP).toEqual(['src/shared.ts'])

    const overBudget = evaluateSeamBudgets(dir, ancestor, fork, { 'src/shared.ts': 1 })
    expect(overBudget[0]?.ok).toBe(false)
    expect(overBudget[0]?.changedLines).toBe(2)

    const withinBudget = evaluateSeamBudgets(dir, ancestor, fork, { 'src/shared.ts': 2 })
    expect(withinBudget[0]?.ok).toBe(true)
  })

  it('enforces append-only released digests', () => {
    const dir = createTempRepo()
    write(
      dir,
      'resources/skills/released-digests.json',
      `${JSON.stringify({ 'skill-a': 'sha256:aaa', 'skill-b': 'sha256:bbb' }, null, 2)}\n`
    )
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'base')
    const base = git(dir, 'rev-parse', 'HEAD')

    write(
      dir,
      'resources/skills/released-digests.json',
      JSON.stringify({ 'skill-a': 'sha256:aaa', 'skill-b': 'sha256:bbb', 'skill-c': 'sha256:ccc' })
    )
    git(dir, 'add', '.')
    expect(verifyAppendOnlyDigests(dir, base, ['resources/skills/released-digests.json'])).toEqual(
      []
    )

    write(
      dir,
      'resources/skills/released-digests.json',
      JSON.stringify({ 'skill-a': 'sha256:CHANGED', 'skill-b': 'sha256:bbb' })
    )
    git(dir, 'add', '.')
    const modified = verifyAppendOnlyDigests(dir, base, ['resources/skills/released-digests.json'])
    expect(modified.length).toBeGreaterThan(0)
    expect(modified[0]).toContain('modified released digest key "skill-a"')

    write(
      dir,
      'resources/skills/released-digests.json',
      JSON.stringify({ 'skill-a': 'sha256:aaa' })
    )
    git(dir, 'add', '.')
    const removed = verifyAppendOnlyDigests(dir, base, ['resources/skills/released-digests.json'])
    expect(removed.some((msg) => msg.includes('removed released digest key "skill-b"'))).toBe(true)
  })

  it('keeps each historical digest with its original skill when the ledger grows', () => {
    const dir = createTempRepo()
    const ledger = 'resources/skills/released-digests.json'
    const original = 'a'.repeat(64)
    const added = 'b'.repeat(64)
    write(dir, ledger, JSON.stringify({ schemaVersion: 1, skills: { one: [original] } }))
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'base')
    write(dir, ledger, JSON.stringify({ schemaVersion: 1, skills: { one: [original, added] } }))
    git(dir, 'add', '.')
    expect(verifyAppendOnlyDigests(dir, 'HEAD', [ledger])).toEqual([])
    write(
      dir,
      ledger,
      JSON.stringify({ schemaVersion: 1, skills: { one: [added], two: [original] } })
    )
    expect(verifyAppendOnlyDigests(dir, 'HEAD', [ledger])).toEqual([
      `resources/skills/released-digests.json (working): removed or altered released digest one:${original}`
    ])
  })

  it('scans Loupist source roots for forbidden upstream leaks', () => {
    const dir = createTempRepo()
    write(dir, 'src/main/loupist/clean.ts', 'export const ok = "https://loupist.com"\n')
    write(dir, 'src/main/loupist/bad.ts', 'export const bad = "https://app.orca.dev/share"\n')
    write(dir, 'src/main/loupist/bad.test.ts', 'export const ok = "https://app.orca.dev/test"\n')
    write(dir, 'src/shared/loupist/telemetry.ts', 'export const host = "https://us.posthog.com"\n')
    write(dir, 'src/shared/loupist/allowed.ts', 'export const old = "~/.orca"\n')

    const leaks = scanUpstreamLeaks(dir, {
      roots: ['src/main/loupist', 'src/shared/loupist'],
      patterns: [
        { id: 'orca-hosted-url', regex: 'https?://[^\'"\\s]*orca\\.(?:so|dev)' },
        { id: 'posthog-host', regex: 'posthog\\.com' },
        { id: 'legacy-orca-home', regex: '~/\\.orca(?![\\w-])' }
      ],
      allowlist: ['src/shared/loupist/allowed.ts']
    })

    expect(leaks.map((l) => `${l.file}:${l.pattern}`)).toEqual([
      'src/main/loupist/bad.ts:orca-hosted-url',
      'src/shared/loupist/telemetry.ts:posthog-host'
    ])
  })
})
