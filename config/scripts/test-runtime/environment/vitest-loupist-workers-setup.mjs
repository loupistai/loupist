import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

const entries = {
  storage: 'storage/loupist-worker-entry.ts',
  database: 'storage/database.ts',
  'asset-cache-worker': 'asset-cache/asset-cache-worker-entry.ts',
  settings: 'processing/settings.ts',
  receipts: 'loupist-receipts-worker-entry.ts'
}

export default async function setup(project) {
  // Keep workers exactly two levels below the checkout for the Windows security add-on.
  const outdir = resolve('.tmp/loupist-test-workers')
  const prefix = randomUUID().slice(0, 12)
  const files = Object.fromEntries(
    Object.keys(entries).map((name) => [name, join(outdir, `${prefix}-${name}.cjs`)])
  )
  function cleanup() {
    process.off('exit', cleanup)
    for (const file of Object.values(files)) {
      rmSync(file, { force: true, recursive: true, maxRetries: 3 })
    }
  }
  process.once('exit', cleanup)
  try {
    await build({
      entryPoints: Object.entries(entries).map(([out, file]) => ({
        in: resolve('src/main/loupist', file),
        out: `${prefix}-${out}`
      })),
      outdir,
      outExtension: { '.js': '.cjs' },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent'
    })
    project.provide('loupistWorkers', files)
    return cleanup
  } catch (error) {
    cleanup()
    throw error
  }
}
