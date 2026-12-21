import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildSync } from 'esbuild'
import { expect, it } from 'vitest'

it.runIf(process.platform === 'darwin')(
  're-enters the bundled desktop from the packaged Node helper exactly once',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loupist-cli-')))
    try {
      const contents = join(root, 'With spaces', 'Loupist.app', 'Contents')
      const launcher = join(contents, 'Resources/bin/loupist')
      const helper = join(contents, 'Helpers/Loupist Agents.app/Contents')
      const cli = join(contents, 'Resources/app.asar.unpacked/out/cli/index.js')
      const desktop = join(contents, 'MacOS/Loupist')
      for (const directory of [dirname(launcher), dirname(desktop), join(helper, 'MacOS')]) {
        mkdirSync(directory, { recursive: true })
      }
      cpSync('resources/darwin/bin/orca', launcher)
      symlinkSync(process.execPath, join(helper, 'MacOS/Loupist Agents'))
      writeFileSync(
        join(helper, 'Info.plist'),
        '<key>LSMinimumSystemVersion</key><string>10.0</string>\n'
      )
      buildSync({
        bundle: true,
        platform: 'node',
        format: 'cjs',
        entryPoints: ['src/cli/runtime/app-launch/packaged-cli-interpreter.ts'],
        outfile: cli,
        footer: { js: 'process.env.VIA_HELPER = "1"; module.exports.reenterPackagedElectron()' }
      })
      writeFileSync(
        desktop,
        '#!/bin/sh\nprintf "%s\\n" "$0" "$@" "$VIA_HELPER" "$ELECTRON_RUN_AS_NODE" "$LOUPIST_CLI_ELECTRON_EXECUTABLE"\n',
        { mode: 0o755 }
      )
      const output = execFileSync(launcher, ['status', 'with spaces'], {
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ORCA_BACKGROUND_LAUNCH: '1',
          PATH: '/usr/bin:/bin',
          LOUPIST_CLI_ELECTRON_EXECUTABLE: '/stale'
        }
      })
      expect(output).toBe([desktop, cli, 'status', 'with spaces', '1', '1', '', ''].join('\n'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
