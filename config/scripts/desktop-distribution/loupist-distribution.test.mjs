import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { taggedDistribution } from './loupist-distribution.cjs'
import { updateManifest } from './macos/package-loupist-update.mjs'
import {
  ALLOWLIST_RECORD_BYTES,
  ALLOWLIST_RECORD_CHARS,
  writeWindowsNsisOwnedManifests
} from './windows/windows-nsis-owned-manifest.cjs'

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

it('generates exact UTF-16LE Windows NSIS manifests with full recursive fixed-width legacy allowlist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loupist-win-manifest-'))
  try {
    const appOut = join(dir, 'win-unpacked')
    const out = join(dir, 'dist')
    mkdirSync(join(appOut, 'resources', 'bin'), { recursive: true })
    mkdirSync(join(appOut, 'resources', 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(appOut, 'resources', 'app.asar.unpacked', 'out', 'main', 'chunks'), {
      recursive: true
    })
    mkdirSync(join(appOut, 'locales'), { recursive: true })
    writeFileSync(join(appOut, 'Loupist.exe'), 'exe')
    writeFileSync(join(appOut, 'Uninstall Loupist.exe'), 'uninst')
    writeFileSync(join(appOut, 'locales', 'en-US.pak'), 'pak')
    writeFileSync(join(appOut, 'resources', 'app.asar'), 'asar')
    writeFileSync(join(appOut, 'resources', 'bin', 'loupist.exe'), 'cli')
    writeFileSync(join(appOut, 'resources', 'node_modules', 'pkg', 'index.js'), 'pkg')
    writeFileSync(join(appOut, 'resources', 'node_modules', 'pkg', 'foo-12345678.js'), 'nonchunk')
    writeFileSync(
      join(
        appOut,
        'resources',
        'app.asar.unpacked',
        'out',
        'main',
        'chunks',
        'node-cli-B3mAeUhR.js'
      ),
      'chunk'
    )

    const parseAllowlist = (filePath) => {
      const buf = readFileSync(filePath)
      expect(buf.length % ALLOWLIST_RECORD_BYTES).toBe(0)
      const records = []
      for (let offset = 0; offset < buf.length; offset += ALLOWLIST_RECORD_BYTES) {
        const raw = buf.subarray(offset, offset + ALLOWLIST_RECORD_BYTES).toString('utf16le')
        expect(raw.length).toBe(ALLOWLIST_RECORD_CHARS)
        const newlineIdx = raw.indexOf('\r\n')
        expect(newlineIdx).toBeGreaterThan(0)
        expect(raw.slice(newlineIdx + 2)).toBe(' '.repeat(ALLOWLIST_RECORD_CHARS - newlineIdx - 2))
        records.push(raw.slice(0, newlineIdx))
      }
      const upper = records.map((entry) => entry.toUpperCase())
      for (let i = 1; i < upper.length; i++) {
        expect(upper[i - 1] < upper[i]).toBe(true)
      }
      return records
    }

    const result = writeWindowsNsisOwnedManifests(appOut, out, 'Loupist')
    const files = readFileSync(result.ownedFilesPath, 'utf16le').trim().split('\r\n')
    const dirs = readFileSync(result.ownedDirsPath, 'utf16le').trim().split('\r\n')
    const legacy = parseAllowlist(result.legacyAllowlistPath)

    expect(files).toContain('Loupist.exe')
    expect(files).toContain('resources\\app.asar')
    expect(files).toContain('resources\\bin\\loupist.exe')
    expect(files).toContain('resources\\node_modules\\pkg\\index.js')
    expect(files).not.toContain('resources\\elevate.exe')
    expect(files).not.toContain('uninstallerIcon.ico')
    expect(files).not.toContain('Uninstall Loupist.exe')
    expect(dirs.indexOf('resources\\node_modules\\pkg')).toBeLessThan(
      dirs.indexOf('resources\\node_modules')
    )
    expect(dirs.indexOf('resources\\bin')).toBeLessThan(dirs.indexOf('resources'))
    expect(legacy).toContain('F|Loupist.exe')
    expect(legacy).toContain('F|Uninstall Loupist.exe')
    expect(legacy).toContain('F|resources\\elevate.exe')
    expect(legacy).not.toContain('F|uninstallerIcon.ico')
    expect(legacy).toContain('D|resources')
    expect(legacy).toContain('D|resources\\node_modules\\pkg')
    expect(legacy).toContain('F|resources\\bin\\loupist.exe')
    expect(legacy).toContain('F|resources\\node_modules\\pkg\\index.js')
    expect(legacy).toContain('H|resources\\app.asar.unpacked\\out\\main\\chunks\\node-cli|.js')
    expect(legacy).not.toContain('H|resources\\node_modules\\pkg\\foo|.js')
    expect(legacy).not.toContain('F|extra.dll')
    expect(legacy).not.toContain('F|resources\\notes.txt')
    expect(legacy).not.toContain('F|resources\\node_modules\\notes.txt')

    const withExtras = writeWindowsNsisOwnedManifests(appOut, out, 'Loupist', {
      includeElevateHelper: true,
      includeUninstallerIcon: true
    })
    const extraFiles = readFileSync(withExtras.ownedFilesPath, 'utf16le').trim().split('\r\n')
    const extraLegacy = parseAllowlist(withExtras.legacyAllowlistPath)
    expect(extraFiles).toContain('resources\\elevate.exe')
    expect(extraFiles).toContain('uninstallerIcon.ico')
    expect(extraLegacy).toContain('F|resources\\elevate.exe')
    expect(extraLegacy).toContain('F|uninstallerIcon.ico')

    symlinkSync(join(appOut, 'Loupist.exe'), join(appOut, 'linked.exe'))
    expect(() => writeWindowsNsisOwnedManifests(appOut, out, 'Loupist')).toThrow(
      'Refusing non-regular entry'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
