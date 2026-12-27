import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'

describe.skipIf(process.platform === 'win32').each(['darwin', 'linux'])(
  '%s packaged CLI',
  (platform) => {
    function fixture() {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'orca-cli-')))
      onTestFinished(() => rmSync(home, { recursive: true, force: true }))
      const mac = platform === 'darwin'
      const app = join(home, 'Loupist.app', 'Contents')
      const resources = join(app, mac ? 'Resources' : 'resources')
      const name = mac ? 'orca' : 'orca-ide'
      const launcher = join(resources, 'bin', 'loupist')
      const electron = join(app, mac ? 'MacOS/Loupist' : 'loupist')
      const metadata = join(resources, 'app.asar.unpacked/out/package.json')
      for (const file of [launcher, electron, metadata]) {
        mkdirSync(dirname(file), { recursive: true })
      }
      copyFileSync(`resources/${platform}/bin/${name}`, launcher)
      writeFileSync(electron, '#!/bin/sh\necho electron\n', { mode: 0o755 })
      writeFileSync(metadata, '{"version":"1.2.3"}\n')
      const custom = join(home, 'custom profile')
      const config = join(home, mac ? 'Library/Application Support' : '.config')
      const run = () =>
        spawnSync('bash', ['-x', launcher, 'status'], {
          env: {
            HOME: home,
            PATH: process.env.PATH,
            ORCA_USER_DATA_PATH: custom,
            ORCA_BACKGROUND_LAUNCH: '1'
          },
          encoding: 'utf8'
        })
      return { metadata, custom, config, run }
    }

    it('starts the bundled CLI without probing runtimes in inherited or Orca profiles', () => {
      const { metadata, custom, config, run } = fixture()
      for (const profile of [custom, join(config, 'Orca'), join(config, 'orca')]) {
        const runtime = join(profile, 'runtime/bun-aot/1.2.3')
        mkdirSync(runtime, { recursive: true })
        writeFileSync(join(runtime, 'orca-runtime.libsqlite3.dylib'), '')
        writeFileSync(join(runtime, '.cli-enabled'), '1\n')
        writeFileSync(join(runtime, 'orca-runtime'), '#!/bin/sh\necho foreign\n', { mode: 0o755 })
      }
      const { stdout, stderr, status } = run()
      expect(status).toBe(0)
      expect(stdout.trim()).toBe('electron')
      expect(stderr).not.toContain(metadata)
      expect(stderr).not.toContain('.cli-enabled')
    })
  }
)
