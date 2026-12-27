import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ensureDevLauncher } from './cli-dev-launcher'

describe.skipIf(process.platform === 'win32')('cli-dev-launcher POSIX shims', () => {
  let root = ''
  let cliEntry = ''

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'orca-cli-dev-launcher-'))
    const cliDir = path.join(root, 'out', 'cli')
    mkdirSync(cliDir, { recursive: true })
    cliEntry = path.join(cliDir, 'index.js')
    writeFileSync(
      cliEntry,
      `const env = process.env
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  userData: env.ORCA_USER_DATA_PATH,
  profile: env.LOUPIST_USER_DATA_PATH,
  cliCommand: env.ORCA_CLI_COMMAND,
  loupistCommand: env.LOUPIST_CLI_COMMAND,
  devInvocation: env.ORCA_DEV_CLI_INVOCATION,
  appExecutable: env.ORCA_APP_EXECUTABLE,
  openCommand: env.LOUPIST_OPEN_COMMAND,
  interpreter: env.LOUPIST_CLI_ELECTRON_EXECUTABLE
}))`
    )
  })

  afterAll(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('pins distinct absolute ORCA_CLI_COMMAND paths and ORCA_DEV_CLI_INVOCATION=1 in loupist-dev and loupist, keeping $ literal', async () => {
    const marker = path.join(root, 'dev-launcher-injected')
    const userDataPath = path.join(root, `profile $EXPANDED $(touch ${marker}) it's`)

    const devShimPath = await ensureDevLauncher({
      platform: process.platform,
      userDataPath,
      execPath: process.execPath,
      cliEntryPath: cliEntry,
      commandName: 'loupist-dev'
    })
    const expectedDevShim = path.join(userDataPath, 'cli', 'bin', 'loupist-dev')
    const expectedAliasShim = path.join(userDataPath, 'cli', 'bin', 'loupist')
    expect(devShimPath).toBe(expectedDevShim)

    const devBytes = readFileSync(expectedDevShim, 'utf8')
    const aliasBytes = readFileSync(expectedAliasShim, 'utf8')
    expect(devBytes).not.toBe(aliasBytes)
    expect(devBytes).not.toContain('$0')
    expect(aliasBytes).not.toContain('$0')

    for (const shimPath of [expectedDevShim, expectedAliasShim]) {
      const result = spawnSync('bash', [shimPath, 'status'], {
        env: {
          ORCA_BACKGROUND_LAUNCH: '1',
          HOME: root,
          PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
          EXPANDED: 'SHOULD_NOT_EXPAND',
          LOUPIST_OPEN_COMMAND: 'stale-open',
          LOUPIST_CLI_ELECTRON_EXECUTABLE: '/stale/interpreter',
          LOUPIST_CLI_COMMAND: '/stale/other/profile/loupist',
          ORCA_CLI_COMMAND: '/Applications/Orca.app/Contents/Resources/bin/orca'
        },
        encoding: 'utf8'
      })
      expect(result.status).toBe(0)
      expect(existsSync(marker)).toBe(false)
      expect(JSON.parse(result.stdout)).toEqual({
        argv: ['status'],
        userData: userDataPath,
        profile: userDataPath,
        cliCommand: shimPath,
        loupistCommand: shimPath,
        devInvocation: '1',
        appExecutable: process.execPath
      })
    }
  })
})
