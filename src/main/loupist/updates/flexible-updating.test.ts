import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getVersion: () => '0.3.15', getPath: () => home, once: () => {} },
  clipboard: { writeText: () => {} },
  powerMonitor: { on: () => {}, off: () => {} },
  shell: { openExternal: async () => {} }
}))
import { formatRedactedUpdateDiagnostics } from '../../../shared/loupist/update-details'
import {
  handleElectronUpdaterProxyLogin,
  shouldAcceptPublicUpdateResponse
} from '../../updater/lifecycle/electron-updater-proxy-session'
import { ReleaseSession } from '../../updater/lifecycle/release-session'
import { canOpenExternalManualFallback, unavailableUpdateState } from './desktop-fallback'
import { resolveDesktopUpdatePolicy, verifyWindowsInstallerPath } from './policy'
import { updatePreferences } from './preferences'
import { parseRelease, RateLimitError } from './release'

let home: string
const sha = (char: string) => char.repeat(64)

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'loupist-flexible-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(home, { recursive: true, force: true })
})

it('migrates legacy preferences cleanly and never restarts from auto-download', async () => {
  await writeFile(join(home, 'loupist-update-checks.json'), JSON.stringify({ automatic: true }))
  expect((await updatePreferences(home)).mode).toBe('notify')

  await writeFile(join(home, 'loupist-update-checks.json'), JSON.stringify({ automatic: false }))
  expect((await updatePreferences(home)).mode).toBe('manual')

  await writeFile(join(home, 'loupist-update-checks.json'), '{broken')
  expect((await updatePreferences(home)).mode).toBe('manual')

  let downloaded = 0
  let restarted = 0
  const prefs = await updatePreferences(home)
  await prefs.save({ mode: 'auto-download', automatic: true })
  const session = new ReleaseSession({
    channel: 'mac',
    current: '0.3.15',
    canInstall: true,
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => ({
        release: {
          version: '0.3.16',
          mac: { sha256: sha('a'), size: 100, manifestSha256: sha('b') }
        }
      }),
      open: async () => {},
      download: async (version) => {
        downloaded++
        return { version, digest: sha('a'), stage: async () => {}, quitAndInstall: () => {} }
      }
    },
    restart: async () => {
      restarted++
    }
  })

  await session.command('check')
  await vi.waitFor(() => expect(session.snapshot().status).toBe('ready'))
  expect(downloaded).toBe(1)
  expect(restarted).toBe(0)

  const nsisSession = new ReleaseSession({
    channel: 'nsis',
    current: '0.3.15',
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: { check: async () => ({ release: null }), open: async () => {} }
  })
  expect(nsisSession.snapshot().mode).toBe('notify')
  expect((await nsisSession.command('set-mode', 'auto-download')).mode).toBe('notify')
})

it('bypasses local cooldown on manual check, honors HTTP 429 Retry-After, and marks 304 cache hits', async () => {
  let checks = 0
  let mode: 'ok' | '304' | '429' = 'ok'
  const retryAt = Date.parse('2099-01-01T00:05:00.000Z')
  const session = new ReleaseSession({
    channel: 'nsis',
    current: '0.3.15',
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => {
        checks++
        if (mode === '304') {
          return { release: null, etag: '"v1"', notModified: true }
        }
        if (mode === '429') {
          throw new RateLimitError(retryAt)
        }
        return { release: null, etag: '"v1"', notModified: false }
      },
      open: async () => {}
    }
  })

  await session.command('check')
  expect(checks).toBe(1)
  expect(session.snapshot().lastCheckFromCache).toBe(false)

  mode = '304'
  await session.command('check')
  expect(checks).toBe(2)
  expect(session.snapshot().lastCheckFromCache).toBe(true)

  mode = '429'
  const limited = await session.command('check')
  expect(limited.failure).toBe('check')
  expect(limited.retryAfterAt).toBe(retryAt)

  const blocked = await session.command('check')
  expect(checks).toBe(3)
  expect(blocked.failure).toBe('check')
})

it('supports cancel-download and install-on-quit arm/revoke with hard-blocked vs fallback-quit results', async () => {
  let aborted = false
  let restartResult: 'commit' | 'hard-block' | 'fail' = 'fail'
  const session = new ReleaseSession({
    channel: 'mac',
    current: '0.3.15',
    canInstall: true,
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => ({
        release: {
          version: '0.3.16',
          mac: { sha256: sha('a'), size: 100, manifestSha256: sha('b') }
        }
      }),
      open: async () => {},
      download: async (version, _assets, _progress, options) => {
        if (aborted) {
          return { version, digest: sha('a'), stage: async () => {}, quitAndInstall: () => {} }
        }
        return await new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('cancelled'))
          })
        })
      }
    },
    restart: async () => {
      const { LifecycleError } = await import('../../core-desktop/lifecycle-coordinator')
      if (restartResult === 'hard-block') {
        throw new LifecycleError('order-submit')
      }
      if (restartResult === 'fail') {
        throw new LifecycleError('instance')
      }
    }
  })

  await session.command('check')
  const downloading = session.command('download', '0.3.16')
  await session.command('cancel-download')
  await downloading
  expect(aborted).toBe(true)
  expect(session.snapshot().status).toBe('available')

  await session.command('download', '0.3.16')
  expect(session.snapshot().status).toBe('ready')
  await session.command('install-on-quit', '0.3.16')
  expect(session.snapshot().installOnQuit).toBe(true)
  expect(session.hasArmedInstallOnQuit()).toBe(true)
  await session.command('cancel-install-on-quit', '0.3.16')
  expect(session.hasArmedInstallOnQuit()).toBe(false)

  await session.command('install-on-quit', '0.3.16')
  restartResult = 'hard-block'
  expect(await session.runArmedInstallOnQuit()).toEqual({
    kind: 'hard-blocked',
    code: 'order-submit'
  })

  await session.command('install-on-quit', '0.3.16')
  restartResult = 'fail'
  expect(await session.runArmedInstallOnQuit()).toBe('fallback-quit')

  await session.command('install-on-quit', '0.3.16')
  restartResult = 'commit'
  expect(await session.runArmedInstallOnQuit()).toBe('committed')
})

it('preserves Store MSIX offline open-store without GitHub traffic and persists Store snooze', async () => {
  let opened = 0
  const session = new ReleaseSession({
    channel: 'store',
    current: '0.3.15',
    storeProductId: '9PNDL3CWJSB4',
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: null,
    store: {
      open: async () => {
        opened++
      }
    }
  })
  expect(session.snapshot().canCheck).toBe(false)
  await session.command('open-store')
  expect(opened).toBe(1)

  const prefs = await updatePreferences(home)
  const storeWithCheck = new ReleaseSession({
    channel: 'store',
    current: '0.3.15',
    storeProductId: '9PNDL3CWJSB4',
    preferences: prefs,
    publish: () => {},
    trace: () => {},
    source: null,
    store: {
      check: async () => true,
      open: async () => {
        opened++
      }
    }
  })
  await storeWithCheck.command('check')
  await storeWithCheck.command('dismiss')
  expect(storeWithCheck.snapshot().dismissed).toBe(true)
  expect((await updatePreferences(home)).storeSnooze?.until).toBeGreaterThan(
    Date.parse('2025-01-01T00:00:00.000Z')
  )
})

it('retains Windows EXE SHA-256, accepts relocated dedicated install dirs, and degrades non-writable macOS builds', async () => {
  const exeDigest = sha('9')
  const parsed = parseRelease(
    {
      draft: false,
      prerelease: false,
      immutable: true,
      tag_name: 'v0.3.16',
      assets: [
        { name: 'SHA256SUMS', state: 'uploaded', size: 100, digest: `sha256:${sha('1')}` },
        {
          name: 'RELEASE-METADATA.json',
          state: 'uploaded',
          size: 100,
          digest: `sha256:${sha('2')}`
        },
        {
          name: 'Loupist-Windows-x64-setup.exe',
          state: 'uploaded',
          size: 5000,
          digest: `sha256:${exeDigest}`
        }
      ]
    },
    '0.3.15',
    'nsis'
  )
  expect(parsed?.windows).toEqual({ sha256: exeDigest, size: 5000 })

  const macPolicy = await resolveDesktopUpdatePolicy({
    platform: 'darwin',
    arch: 'arm64',
    packaged: true,
    standardDesktop: true,
    standardUserData: false,
    serve: false,
    env: {},
    version: '0.3.15',
    commit: 'a'.repeat(40),
    tag: 'v0.3.15',
    marker: async () => ({ channel: 'mac', version: '0.3.15', commit: 'a'.repeat(40) }),
    noPackageIdentity: async () => false,
    verifiedInstaller: async () => false,
    verifiedMac: async () => false,
    verifiedMacSignature: async () => true,
    writableMacBundle: async () => false
  })
  expect(macPolicy).toEqual({ channel: 'mac', canInstall: false, refusal: 'writable' })

  const dedicated = join(home, 'dedicated')
  await mkdir(dedicated, { recursive: true })
  await writeFile(join(dedicated, 'Loupist.exe'), 'exe')
  await writeFile(join(dedicated, 'Uninstall Loupist.exe'), 'uninst')
  // P1.1: non-default relocated directories must be rejected to match fixed NSIS uninstaller hooks.
  await expect(
    verifyWindowsInstallerPath(join(dedicated, 'Loupist.exe'), join(home, 'localappdata'))
  ).resolves.toBe(false)
  await expect(
    verifyWindowsInstallerPath(
      'C:\\Users\\bad\\AppData\\Local\\Temp\\ns1.tmp\\old-install\\Loupist.exe',
      'C:\\Users\\u\\AppData\\Local\\Loupist'
    )
  ).rejects.toThrow()
  const overlay = await readFile(
    join(process.cwd(), 'config/loupist-electron-builder.overlay.cjs'),
    'utf8'
  )
  expect(overlay).toContain('packElevateHelper: false')
  expect(overlay).toContain('includeElevateHelper')
  expect(overlay).toContain('includeUninstallerIcon')
  const nsisHooks = await readFile(
    join(process.cwd(), 'config/nsis/loupist-installer-hooks.nsh'),
    'utf8'
  )
  expect(nsisHooks).toContain('!include "LogicLib.nsh"')
  expect(nsisHooks).toContain('!macro LOUPIST_WRITE_INSTALL_LOCK PID_REG LABEL_SUFFIX')
  expect(nsisHooks).toContain('loupist_write_lock_done_${LABEL_SUFFIX}:')
  expect(nsisHooks).not.toContain('loupist_write_lock_done:')
  expect(nsisHooks).toContain('!insertmacro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK $6 initial')
  expect(nsisHooks).toContain('!insertmacro LOUPIST_ACQUIRE_OWNED_INSTALL_LOCK $6 retry')
  expect(nsisHooks).toContain('!define MUI_CUSTOMFUNCTION_ABORT LoupistAbort')
  expect(nsisHooks).toContain('!define MUI_CUSTOMFUNCTION_UNABORT un.LoupistAbort')
  expect(nsisHooks).toContain('!macro customHeader')
  expect(nsisHooks).not.toMatch(/^\s*Function\s+\.onUserAbort\b/m)
  expect(nsisHooks).not.toMatch(/^\s*Function\s+un\.onUserAbort\b/m)
  expect(nsisHooks).toContain('Function .onInstFailed')
  expect(nsisHooks).toContain('Function un.onUninstFailed')
  expect(nsisHooks).toContain('GetFinalPathNameByHandleW')
  expect(nsisHooks).toContain('LOUPIST_FILE_ATTRIBUTE_REPARSE_POINT')
  expect(nsisHooks).toContain('Function LoupistVerifyTreeNoReparse')
  expect(nsisHooks).toContain('Function LoupistManifestContainsEntry')
  expect(nsisHooks).toContain('Function LoupistMatchHashedAssetEntry')
  expect(nsisHooks).toContain('Function LoupistVerifyTreeAgainstManifest')
  expect(nsisHooks).not.toContain('Function LoupistVerifyDirAgainstManifest')
  expect(nsisHooks).toContain('CompareStringOrdinal')
  expect(nsisHooks).toContain('StrSpnW')
  expect(nsisHooks).toContain('LoupistOwnedRemoval')
  expect(nsisHooks).toContain('Function un.LoupistRestoreRollbackTree')
  expect(nsisHooks).not.toContain('un.LoupistRestoreMovedFiles')
  expect(nsisHooks).toContain('$LOCALAPPDATA\\Loupist\\.rollback-')
  expect(nsisHooks).toContain('$loupistRestoreFailed')
  expect(nsisHooks).not.toContain('loupist-moved-files.txt')
  expect(nsisHooks).not.toMatch(/^\s*RMDir\s+\/r\b/im)
  expect(nsisHooks).not.toContain('!macro customUnInstall')
  expect(nsisHooks).toContain('!macro customRemoveFiles')
  expect(nsisHooks).toContain('LOUPIST_OWNED_FILES_MANIFEST')
  expect(nsisHooks).toContain('LOUPIST_OWNED_DIRS_MANIFEST')
  expect(nsisHooks).toContain('LOUPIST_LEGACY_ALLOWLIST_MANIFEST')
  expect(nsisHooks).not.toContain('".dll"')
  expect(nsisHooks).not.toContain('".pak"')
  expect(nsisHooks).toContain('loupistLockOwned')
  expect(nsisHooks).toContain('loupistLockPid')
  const customUnInitBody = (nsisHooks.split('!macro customUnInit')[1] ?? '').split('!macroend')[0]
  expect(customUnInitBody).toContain('LOUPIST_ABORT_UNSAFE')
  expect(customUnInitBody).not.toMatch(/^\s*Abort\b/m)
  const customRemoveFilesBody = (nsisHooks.split('!macro customRemoveFiles')[1] ?? '').split(
    '!macroend'
  )[0]
  const commitIdx = customRemoveFilesBody.indexOf('RMDir "$INSTDIR"')
  const unregIdx = customRemoveFilesBody.indexOf('LOUPIST_UNREGISTER_DOCUMENT_OPEN_WITH')
  const releaseIdx = customRemoveFilesBody.indexOf('LOUPIST_RELEASE_OWNED_INSTALL_LOCK')
  expect(commitIdx).toBeGreaterThan(-1)
  expect(unregIdx).toBeGreaterThan(commitIdx)
  expect(releaseIdx).toBeGreaterThan(unregIdx)
  // P2.2: Store identity stays retained on startup failure; unknown Windows installs block GitHub fallback.
  expect(unavailableUpdateState('unexpected', 'store')).toMatchObject({
    channel: 'store',
    storeProductId: '9PNDL3CWJSB4',
    failure: 'unexpected'
  })
  if (process.platform === 'win32') {
    expect(canOpenExternalManualFallback('unknown')).toBe(false)
    expect(canOpenExternalManualFallback('nsis')).toBe(true)
  }
  expect(canOpenExternalManualFallback('store')).toBe(false)
})

it('accepts chunked/identity public update responses, cancels unsupported proxy auth, and redacts diagnostics', () => {
  const policy = {
    allow: (url: string) => url.startsWith('https://github.com/'),
    expectedSize: () => 512
  }
  expect(shouldAcceptPublicUpdateResponse(200, { 'transfer-encoding': ['chunked'] }, policy)).toBe(
    true
  )
  expect(
    shouldAcceptPublicUpdateResponse(
      200,
      { 'content-length': ['512'], 'content-encoding': ['identity'] },
      policy
    )
  ).toBe(true)
  expect(shouldAcceptPublicUpdateResponse(200, { 'content-length': ['511'] }, policy)).toBe(false)
  expect(shouldAcceptPublicUpdateResponse(200, { 'content-encoding': ['gzip'] }, policy)).toBe(
    false
  )

  let cancelled = false
  handleElectronUpdaterProxyLogin(
    { isProxy: false, host: 'example.com', port: 443, scheme: 'basic', realm: 'r' },
    () => {
      cancelled = true
    }
  )
  expect(cancelled).toBe(true)

  const text = formatRedactedUpdateDiagnostics(
    {
      appVersion: '0.3.15',
      platform: 'darwin',
      arch: 'arm64',
      channel: 'mac',
      status: 'error',
      stage: 'shipit',
      reason: 'owner-live',
      errno: 'EACCES',
      attempt: 2,
      submitted: false,
      blockerKinds: ['browser', 'server'],
      targetVersion: '0.3.16'
    },
    [
      '2026-12-31T00:00:00.000Z shipit 1',
      '/Users/secret/path/token=abc123 https://private.test/?key=1 pid=9999'
    ]
  )
  expect(text).toContain('appVersion: 0.3.15')
  expect(text).toContain('errno: EACCES')
  expect(text).toContain('blockerKinds: browser,server')
  expect(text).toContain('2026-12-31T00:00:00.000Z shipit 1')
  expect(text).not.toContain('/Users/secret')
  expect(text).not.toContain('private.test')
  expect(text).not.toContain('pid=9999')
})

it('supplies matching synthetic SHA-256 digests in rehearsalSource', async () => {
  const { rehearsalSource } = await import('./rehearsal')
  const source = rehearsalSource()
  const snapshot = await source.check('0.0.0', 'mac', async () => {}, new AbortController().signal)
  expect(snapshot.release?.mac?.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(snapshot.release?.mac?.manifestSha256).toBe(snapshot.release?.mac?.sha256)
  const downloaded = await source.download?.('0.0.0', snapshot.release!.mac!, () => {})
  expect(downloaded?.digest).toBe(snapshot.release?.mac?.sha256)
})
