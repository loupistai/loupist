import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { admitDesktop } from '../../../build-plugins/mac-local-bootstrap'

const { paths, switches } = vi.hoisted(() => ({
  paths: new Map<string, string>(),
  switches: new Set<string>()
}))
const nativeHome = '/home/test'
const contents = join('/Applications', 'Loupist.app', 'Contents')
vi.mock('electron', () => ({
  app: {
    getName: () => 'Loupist Local',
    getAppPath: () => join(contents, 'Resources', 'app.asar'),
    isPackaged: true,
    getPath: (name: string) => paths.get(name),
    isReady: () => false,
    setPath: (name: string, value: string) => paths.set(name, value),
    setAppLogsPath: (value: string) => paths.set('logs', value),
    once() {},
    commandLine: { appendSwitch: (name: string) => switches.add(name) }
  }
}))
vi.mock(import('../../../../src/main/startup/mac-local-build'), async (original) => ({
  ...(await original()),
  macLocalBuild: true
}))
vi.mock('node:os', () => ({
  homedir: () => process.env.HOME,
  userInfo: () => ({ homedir: nativeHome, uid: 501 })
}))
vi.mock(
  import('../../../../src/main/startup/profile-startup/mac-local-admission'),
  async (original) => ({
    ...(await original()),
    checkMacLocalBundle: async () => {}
  })
)
vi.mock(
  import('../../../../src/main/startup/profile-startup/mac-local-profile'),
  async (original) => {
    const profile = await original()
    return {
      ...profile,
      prepareLocalProfile: async (home, _uid, background) => profile.localPaths(home, background)
    }
  }
)

afterEach(() => {
  vi.unstubAllGlobals()
  paths.clear()
  switches.clear()
})

it.each([false, true])(
  'pins the profile and keychain before ready (background=%s)',
  async (background) => {
    const login = {
      HOME: nativeHome,
      USER: 'test',
      SHELL: '/bin/zsh',
      PATH: '/opt/homebrew/bin:/home/test/.local/bin:/usr/bin:/bin',
      LANG: 'ko_KR.UTF-8'
    }
    const env: NodeJS.ProcessEnv = {
      ...login,
      ORCA_BACKGROUND_LAUNCH: background ? '1' : '0',
      ORCA_RUNTIME_SOCKET: '/tmp/orca.sock',
      ORCA_BYPASS_SINGLE_INSTANCE_LOCK: '1',
      ORCA_DESKTOP_CORE_OWNER: 'external',
      LOUPIST_USER_DATA_PATH: '/tmp/foreign',
      ORCA_USER_DATA_PATH: '/tmp/foreign',
      ELECTRON_TEST: '1',
      NODE_PATH: '/tmp/foreign',
      DYLD_TEST: '1',
      VITE_TEST: '1'
    }
    paths.set('home', nativeHome)
    const execPath = join(contents, 'MacOS', 'Loupist')
    vi.stubGlobal('process', {
      env,
      platform: 'darwin',
      type: 'browser',
      execPath,
      resourcesPath: join(contents, 'Resources'),
      argv: background ? [execPath, '--remote-debugging-pipe'] : [execPath],
      execArgv: [],
      getuid: () => 501,
      geteuid: () => 501,
      chdir() {}
    })
    await admitDesktop()
    const root = join(
      nativeHome,
      'Library/Application Support',
      background ? 'loupist-desktop-local-qa' : 'loupist-desktop-local'
    )
    expect(Object.fromEntries(paths)).toEqual({
      home: background ? root : nativeHome,
      userData: root,
      sessionData: root,
      appData: join(root, 'Library/Application Support'),
      temp: join(root, 'tmp'),
      crashDumps: join(root, 'Library/CrashDumps'),
      logs: join(root, 'Library/Logs')
    })
    expect(switches.has('use-mock-keychain')).toBe(background)
    vi.resetModules()
    await import('../../../../src/main/startup/loupist-desktop-launch-check')
    const { safeStorageWithheldReason } =
      await import('../../../../src/main/host/safe-storage-availability')
    expect(safeStorageWithheldReason() !== null).toBe(background)
    expect(env).toEqual({
      ...(background
        ? {
            ORCA_BACKGROUND_LAUNCH: '1',
            HOME: root,
            USERPROFILE: root,
            PATH: '/usr/bin:/bin',
            APPDATA: paths.get('appData'),
            XDG_CONFIG_HOME: paths.get('appData'),
            XDG_CACHE_HOME: join(root, 'Library/Caches'),
            XDG_RUNTIME_DIR: paths.get('temp'),
            TMPDIR: paths.get('temp'),
            TMP: paths.get('temp'),
            TEMP: paths.get('temp')
          }
        : login),
      LOUPIST_USER_DATA_PATH: root,
      ORCA_USER_DATA_PATH: root,
      NODE_DISABLE_COMPILE_CACHE: '1'
    })
  }
)
