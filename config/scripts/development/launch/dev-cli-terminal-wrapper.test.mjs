import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prepareDevCliTerminalWrappers } from './dev-cli-terminal-wrapper.mjs'

const projectDir = path.resolve(import.meta.dirname, '../../../..')
const nodeExecutable = process.env.ORCA_TEST_NODE_EXECUTABLE ?? process.execPath
const launcherFiles = [
  'src/shared/app-lifecycle/identity/loupist-product.json',
  'config/scripts/development/launch/orca-dev.mjs',
  'config/scripts/development/launch/dev-cli-terminal-wrapper.mjs',
  'config/scripts/development/instance-isolation/dev-instance-isolation.mjs'
]

const fixtureCli = `
  const env = process.env
  process.stdout.write(JSON.stringify({
    entry: process.argv[1],
    argv: process.argv.slice(2),
    userData: env.ORCA_USER_DATA_PATH,
    appExecutable: env.ORCA_APP_EXECUTABLE,
    pin: env.LOUPIST_USER_DATA_PATH,
    command: env.ORCA_CLI_COMMAND,
    remote: env.ORCA_ENVIRONMENT,
    runtimeSocket: env.ORCA_RUNTIME_SOCKET,
    pairing: env.ORCA_PAIRING_CODE,
    open: env.LOUPIST_OPEN_COMMAND
  }))
`

function createFakeCheckout(root, name) {
  const dir = path.join(root, name)
  for (const file of launcherFiles) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    copyFileSync(path.join(projectDir, file), path.join(dir, file))
  }
  mkdirSync(path.join(dir, 'out', 'cli'), { recursive: true })
  writeFileSync(path.join(dir, 'out', 'cli', 'index.js'), fixtureCli)
  return {
    dir,
    launcher: path.join(dir, 'config/scripts/development/launch/orca-dev.mjs')
  }
}

function baseProcessEnv(homeRoot) {
  return {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ORCA_BACKGROUND_LAUNCH: '1',
    HOME: homeRoot,
    USERPROFILE: homeRoot,
    APPDATA: path.join(homeRoot, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(homeRoot, '.config')
  }
}

describe('dev-cli-terminal-wrapper quoting and shim ownership', { timeout: 60_000 }, () => {
  let root
  let homeEnv
  let checkoutA

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'orca-dev-shim-guard-')))
    const homeRoot = path.join(root, 'home')
    mkdirSync(homeRoot, { recursive: true })
    homeEnv = baseProcessEnv(homeRoot)
    checkoutA = createFakeCheckout(root, 'checkout-a')
  })

  afterAll(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'single-quotes POSIX wrapper paths so $(), backticks, $VAR, and apostrophes stay literal',
    () => {
      const subshellMarker = path.join(root, 'subshell-ran')
      const backtickMarker = path.join(root, 'backtick-ran')
      const { dir: trickyCheckout } = createFakeCheckout(
        root,
        `repo $(touch ${subshellMarker}) \`touch ${backtickMarker}\` $EXPANDED it's`
      )
      const trickyProfile = path.join(root, `profile $(touch ${subshellMarker}) $EXPANDED it's`)
      const trickyElectron = path.join(root, `electron $EXPANDED it's`)

      const { launcherPath } = prepareDevCliTerminalWrappers({
        repoRoot: trickyCheckout,
        userDataPath: trickyProfile,
        electronExecutable: trickyElectron
      })

      const result = spawnSync('bash', [launcherPath, 'status', '--json'], {
        env: {
          ...homeEnv,
          PATH: `${path.dirname(nodeExecutable)}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
          ORCA_ENVIRONMENT: 'remote',
          ORCA_RUNTIME_SOCKET: '/tmp/stale-orca.sock',
          ORCA_PAIRING_CODE: 'stale',
          LOUPIST_OPEN_COMMAND: 'stale',
          EXPANDED: 'SHOULD_NOT_EXPAND'
        },
        encoding: 'utf8'
      })
      expect(result.status).toBe(0)
      expect(existsSync(subshellMarker)).toBe(false)
      expect(existsSync(backtickMarker)).toBe(false)
      expect(JSON.parse(result.stdout)).toEqual({
        entry: path.join(trickyCheckout, 'out', 'cli', 'index.js'),
        argv: ['status', '--json'],
        userData: trickyProfile,
        pin: trickyProfile,
        command: launcherPath,
        appExecutable: trickyElectron
      })
    }
  )

  it('keeps help and version local without admitting executable arguments on a fresh profile', () => {
    const rawCliCommand = `/tmp/fake\x1b[31m\n\r\x9b2J/orca`
    const env = {
      ...homeEnv,
      ORCA_CLI_COMMAND: rawCliCommand,
      LOUPIST_CLI_COMMAND: rawCliCommand,
      ORCA_USER_DATA_PATH: path.join(root, 'real-profile'),
      ORCA_RUNTIME_SOCKET: 'foreign.sock'
    }
    const invoke = (...argv) =>
      spawnSync(nodeExecutable, [checkoutA.launcher, ...argv], { env, encoding: 'utf8' })
    for (const args of [[], ['help', 'world'], ['--help'], ['--version'], ['-v']]) {
      const result = invoke(...args)
      expect(result.status).toBe(0)
      const info = JSON.parse(result.stdout)
      expect(info.entry).toBe(path.join(checkoutA.dir, 'out', 'cli', 'index.js'))
      expect(info.command).toBeUndefined()
      expect(info.runtimeSocket).toBeUndefined()
      expect(existsSync(info.userData)).toBe(false)
    }
    for (const args of [
      ['status'],
      ['--version', 'status'],
      ['status', '--help', '--help=false'],
      ['mcp', 'stdio-bridge', '--help'],
      ['agent-teams-tmux', '--help']
    ]) {
      const result = invoke(...args)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('No matching profile-local')
      for (const fragment of ['\x1b', '\x9b', '\r', '/tmp/fake']) {
        expect(result.stderr).not.toContain(fragment)
      }
    }
  })

  it.skipIf(process.platform === 'win32')(
    'refreshes a stale profile launcher on open without invoking the inherited session CLI',
    () => {
      const marker = path.join(root, 'session-cli-ran')
      const inherited = path.join(root, 'session-cli')
      writeFileSync(inherited, '#!/bin/sh\ntouch "$MARKER"\n', { mode: 0o700 })
      const env = {
        ...baseProcessEnv(path.join(root, 'stale-home')),
        ORCA_CLI_COMMAND: inherited,
        MARKER: marker
      }
      const invoke = (arg) =>
        spawnSync(nodeExecutable, [checkoutA.launcher, arg], { env, encoding: 'utf8' })
      const { command } = JSON.parse(invoke('open').stdout)
      writeFileSync(
        command,
        `#!/bin/sh\nexec node "${path.join(checkoutA.dir, 'out', 'cli', 'index.js')}" "$@"\n`
      )
      expect(invoke('status').status).toBe(1)
      expect(invoke('open').status).toBe(0)
      const replay = spawnSync(command, ['status'], { env, encoding: 'utf8' })
      expect(JSON.parse(replay.stdout).command).toBe(command)
      expect(existsSync(marker)).toBe(false)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'pins session replays to the original checkout and profile after the active profile changes',
    () => {
      const checkoutB = createFakeCheckout(root, 'checkout-b')
      const alias = path.join(root, 'orca')
      symlinkSync(checkoutA.launcher, alias)
      const other = path.join(root, 'foreign-profile')
      const env = {
        ...baseProcessEnv(path.join(root, 'replay-home')),
        ORCA_USER_DATA_PATH: other,
        ORCA_DEV_USER_DATA_PATH: other,
        ORCA_CLI_COMMAND: checkoutB.launcher
      }
      const start = spawnSync(nodeExecutable, [alias, 'open'], { env, encoding: 'utf8' })
      expect(start.status).toBe(0)
      const { command, userData } = JSON.parse(start.stdout)
      expect(command).toBe(path.join(userData, 'cli', 'bin', 'loupist-dev'))
      expect(existsSync(other)).toBe(false)
      expect(existsSync(path.join(checkoutA.dir, 'out', 'bin'))).toBe(false)
      writeFileSync(
        path.join(checkoutA.dir, 'out', 'dev-instance.json'),
        JSON.stringify({ userData: other, profile: 'worktree' })
      )
      const replay = spawnSync(command, ['status'], {
        env: { ...env, ORCA_DEV_PROFILE: 'worktree' },
        encoding: 'utf8'
      })
      expect(replay.status).toBe(0)
      expect(JSON.parse(replay.stdout)).toMatchObject({
        entry: path.join(checkoutA.dir, 'out', 'cli', 'index.js'),
        command,
        userData,
        pin: userData
      })
    }
  )
})
