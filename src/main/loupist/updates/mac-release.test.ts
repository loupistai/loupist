import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  allowMacAssetRequest,
  macReleaseFiles,
  parseMacManifest,
  verifyMacCache,
  verifyMacUpdateConfig,
  verifyMacZip
} from './mac-release'
import { consentStaging } from '../../updater/mac-install/consent-staging'

const files = macReleaseFiles('0.3.3', '0.3.2')
const sha512 =
  '0b902iJo/xqTy5EpkXKsWFWEzwksF/QKQ+QSsmDM0x5dAbOCk7IJbLthRWZ/gcW3ESDDin6oPrFswjf4ctnkpA=='
const raw = `version: 0.3.3
releaseDate: 2026-12-17T12:00:00.000Z
vendor:
  daemonProtocolVersion: 1000
files:
  - url: Loupist-0.3.3-macOS-arm64.zip
    size: 7
    sha512: ${sha512}
path: Loupist-0.3.3-macOS-arm64.zip
sha512: ${sha512}
minimumSystemVersion: 22.5.0
`
const assets = {
  sha256: 'c34934e8d72760daf4549c4bae4a474236f6bb0aca17631ea706beae856d762c',
  size: 7,
  manifestSha256: createHash('sha256').update(raw).digest('hex')
}

it('accepts only the pinned Mac manifest and rejects incompatible or redirected updates even with a new digest', () => {
  expect(parseMacManifest(Buffer.from(raw), files, assets, '22.5.0').files[0].url).toBe(
    'Loupist-0.3.3-macOS-arm64.zip'
  )
  expect(() => parseMacManifest(Buffer.from(raw), files, assets, '22.4.0')).toThrow()
  expect(() => parseMacManifest(Buffer.from(`${raw}\n`), files, assets, '22.5.0')).toThrow()
  for (const modified of [
    raw.replace('version: 0.3.3', 'version: 0.3.2'),
    raw.replace('url: Loupist-', 'url: https://example.org/Loupist-'),
    raw.replace('url: Loupist-', 'url: ../Loupist-'),
    raw.replace('arm64', 'x64'),
    raw.replace('1000', '1'),
    raw.replace('daemonProtocolVersion', 'other'),
    raw.replace('size: 7', 'size: 6'),
    raw.replace(sha512, 'invalid'),
    raw.replace('22.5.0', '0.0.0'),
    `${raw}packages: {}\n`
  ]) {
    const pinned = {
      ...assets,
      manifestSha256: createHash('sha256').update(modified).digest('hex')
    }
    expect(() => parseMacManifest(Buffer.from(modified), files, pinned, '22.5.0')).toThrow()
  }
  for (const version of ['0.3.1', '0.3.2', '0.3.3-beta.1', '0.3.3/other']) {
    expect(() => macReleaseFiles(version, '0.3.2')).toThrow()
  }
})

it('pins the requested path on GitHub and limits redirects to credential-free HTTPS asset hosts', () => {
  expect(
    allowMacAssetRequest(
      'https://github.com/loupistai/loupist/releases/download/v0.3.3/latest-mac.yml',
      files.manifest
    )
  ).toBe(true)
  const redirect = 'https://release-assets.githubusercontent.com/object?sig=1'
  expect(allowMacAssetRequest(redirect, files.zip)).toBe(true)
  expect(allowMacAssetRequest(redirect, null)).toBe(false)
  for (const url of [
    'https://orca.dev',
    'https://onorca.com',
    files.zip.replace('loupistai/loupist', 'stablyai/orca')
  ]) {
    expect(allowMacAssetRequest(url, url)).toBe(false)
    expect(allowMacAssetRequest(redirect, url)).toBe(false)
  }
  for (const url of [
    files.zip,
    'https://orca.dev/update',
    'https://github.com/stablyai/orca/releases/download/v0.3.3/latest-mac.yml',
    'https://onorca.com/',
    files.manifest.replace('v0.3.3', 'v0.3.2'),
    files.manifest.replace('loupistai', 'another'),
    redirect.replace('https:', 'http:'),
    redirect.replace('.com/', '.com.other.org/'),
    redirect.replace('.com/', '.com:8080/'),
    redirect.replace('https://', 'https://token@'),
    'file:///tmp/update.zip'
  ]) {
    expect(allowMacAssetRequest(url, files.manifest)).toBe(false)
  }
})

it('detects a replaced or truncated ZIP and refuses caches redirected to another app', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loupist-update-'))
  try {
    const path = join(root, 'update.zip')
    await writeFile(path, 'Loupist')
    await verifyMacZip(path, assets, sha512)
    await expect(verifyMacZip(path, assets, 'invalid')).rejects.toThrow()
    await expect(
      verifyMacZip(path, { ...assets, sha256: 'f'.repeat(64) }, sha512)
    ).rejects.toThrow()
    await writeFile(path, 'LoupisX')
    await expect(verifyMacZip(path, assets, sha512)).rejects.toThrow()
    await writeFile(path, 'Lou')
    await expect(verifyMacZip(path, assets, sha512)).rejects.toThrow()
    const cache = join(root, 'loupist-updater')
    const other = join(root, 'com.stablyai.orca.ShipIt')
    await mkdir(cache, { mode: 0o700 })
    await mkdir(other, { mode: 0o700 })
    await chmod(cache, 0o755)
    await expect(verifyMacCache(cache)).rejects.toThrow()
    await chmod(cache, 0o700)
    await verifyMacCache(cache)
    await writeFile(join(other, 'ShipItState.plist'), 'preserve')
    await symlink(other, join(cache, 'pending'), 'junction')
    await expect(verifyMacCache(cache)).rejects.toThrow()
    await writeFile(join(root, 'app-update.yml'), 'updaterCacheDirName: com.stablyai.orca.ShipIt')
    await expect(verifyMacUpdateConfig(root)).rejects.toThrow()
    expect(await readFile(join(other, 'ShipItState.plist'), 'utf8')).toBe('preserve')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('requires a fresh native staging result and consumes restart consent once', async () => {
  let installed = 0
  const native = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:8282',
    checkForUpdates: () => {
      native.emit('error', new Error('Invalid signature'))
    }
  })
  const install = (): void => {
    installed++
  }
  const failed = consentStaging(native, async () => {}, install)
  await expect(failed.stage()).rejects.toThrow('Invalid signature')
  // Conclusive native rejection resets cleanly for retry while ignoring uncorrelated events.
  native.emit('update-downloaded')
  expect(() => failed.quitAndInstall()).toThrow()
  await expect(failed.stage()).rejects.toThrow('Invalid signature')
  native.checkForUpdates = () => {
    native.emit('update-downloaded')
  }
  const ready = consentStaging(native, async () => {}, install)
  expect(() => ready.quitAndInstall()).toThrow()
  await expect(
    ready.stage(async () => {
      throw new Error('Handoff failed')
    })
  ).rejects.toThrow('Handoff failed')
  await ready.stage()
  await expect(ready.stage()).rejects.toThrow()
  expect(installed).toBe(0)
  ready.quitAndInstall()
  expect(() => ready.quitAndInstall()).toThrow()
  expect(installed).toBe(1)
})
