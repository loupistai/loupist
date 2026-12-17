import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { stampStoreDistribution, storeManifest } from './package-windows-msix.mjs'

it('maps stable desktop versions to the existing x64 Store identity, reserving revision zero', () => {
  const xml = storeManifest('0.3.0')
  expect(xml).toContain(
    'Name="JunhoYoon.Loupist" Publisher="CN=9E1DEEF2-F876-491D-8170-F745F6A833EA"'
  )
  expect(xml).toContain('ProcessorArchitecture="x64" Version="0.3.0.0"')
  expect(xml).toContain('Executable="Loupist.exe"')
  expect(xml).toContain('<uap:Protocol Name="loupist"')
  expect(storeManifest('0.3.12')).toContain('Version="0.3.12.0"')
  for (const version of ['0.0.0', '0.3.0-rc.1', '0.03.1', '0.3.65536', '1.0.0.1']) {
    expect(() => storeManifest(version)).toThrow()
  }
})

it('replaces the standalone marker in Store staging and rejects an updater config', () => {
  const resources = mkdtempSync(join(tmpdir(), 'loupist-store-'))
  try {
    const path = join(resources, 'loupist-distribution.json')
    const version = '1.2.3'
    const commit = '7'.repeat(40)
    writeFileSync(path, JSON.stringify({ channel: 'nsis', version, commit }))
    stampStoreDistribution(resources, version, commit)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ channel: 'store', version, commit })
    writeFileSync(join(resources, 'app-update.yml'), 'provider: generic')
    expect(() => stampStoreDistribution(resources, version, commit)).toThrow(
      'Unexpected Store updater config'
    )
  } finally {
    rmSync(resources, { recursive: true, force: true })
  }
})
