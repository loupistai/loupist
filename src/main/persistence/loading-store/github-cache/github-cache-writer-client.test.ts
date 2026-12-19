import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { readGitHubCacheDatabase } from './github-cache-database'

it('commits the first cache flush without inheriting Electron main startup hooks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loupist-cache-writer-'))
  try {
    await build({
      entryPoints: [
        join(__dirname, 'github-cache-writer-client.ts'),
        join(__dirname, 'github-cache-writer-worker-entry.ts')
      ],
      outdir: root,
      bundle: true,
      platform: 'node',
      format: 'cjs'
    })
    // A main-only preload fails deterministically where an inherited --inspect-brk would hang.
    writeFileSync(
      join(root, 'main-only.cjs'),
      `if (!require('node:worker_threads').isMainThread) throw Error('Worker inherited main preload')`
    )
    const flush = `
      const { writeGitHubCacheRowsOffMain } = require('./github-cache-writer-client')
      const rows = [{ key: 'pr\\0o/r#1', json: '{"fetchedAt":1}' }]
      const keepAlive = setInterval(() => {}, 1000)
      writeGitHubCacheRowsOffMain('orca-data.json', rows, {
        busyTimeoutMs: 500, importedLegacyFileHash: null
      }).finally(() => clearInterval(keepAlive))
    `
    execFileSync(process.execPath, ['--require', './main-only.cjs', '-e', flush], {
      cwd: root,
      env: { ...process.env, ORCA_GITHUB_CACHE_WRITER_INLINE: '0' },
      windowsHide: true,
      timeout: 10_000
    })
    expect(readGitHubCacheDatabase(join(root, 'orca-data.json')).cache).toEqual({
      pr: { 'o/r#1': { fetchedAt: 1 } },
      issue: {}
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
