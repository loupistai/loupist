import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { taggedDistribution } from './loupist-distribution.cjs'
import { updateManifest } from './macos/package-loupist-update.mjs'

const commit = '8'.repeat(40)
const version = '1.2.3'
const windows = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'loupistai/loupist',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/tags/v1.2.3',
  GITHUB_SHA: commit,
  GITHUB_WORKFLOW_REF: 'loupistai/loupist/.github/workflows/windows-release.yml@refs/tags/v1.2.3'
}

it('restricts standalone markers to the matching release tag and distribution', () => {
  const mac = {
    ...windows,
    GITHUB_WORKFLOW_REF: 'loupistai/loupist/.github/workflows/macos-release.yml@refs/tags/v1.2.3',
    LOUPIST_MAC_SIGN: 'developer-id',
    APPLE_TEAM_ID: 'FX2J28HNK6'
  }
  const standalone = (overrides) =>
    taggedDistribution(version, 'win32', 'x64', { ...windows, ...overrides })
  const signed = (overrides) =>
    taggedDistribution(version, 'darwin', 'arm64', { ...mac, ...overrides })
  expect(standalone()).toEqual({ channel: 'nsis', version, commit })
  expect(signed()).toEqual({ channel: 'mac', version, commit })
  expect(standalone({ GITHUB_REF: 'refs/heads/main' })).toBeNull()
  expect(standalone({ GITHUB_REPOSITORY: 'fork/loupist' })).toBeNull()
  expect(standalone({ ORCA_WIN_ADHOC: '1' })).toBeNull()
  expect(signed({ GITHUB_REF: 'refs/tags/v1.2.4' })).toBeNull()
  expect(signed({ LOUPIST_MAC_SIGN: 'adhoc' })).toBeNull()
  expect(signed({ APPLE_TEAM_ID: '0000000000' })).toBeNull()
  expect(taggedDistribution(version, 'darwin', 'x64', mac)).toBeNull()
  expect(taggedDistribution(version, 'win32', 'arm64', windows)).toBeNull()
})

it('binds both manifest checksums to the sole versioned arm64 ZIP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loupist-manifest-'))
  try {
    const path = 'Loupist-1.2.3-macOS-arm64.zip'
    const archive = join(dir, path)
    writeFileSync(archive, 'abc')
    const sha512 =
      '3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw=='
    expect(await updateManifest(archive, version)).toMatchObject({
      version,
      path,
      sha512,
      files: [{ url: path, size: 3, sha512 }]
    })
    await expect(updateManifest(archive, '1.2.4')).rejects.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
