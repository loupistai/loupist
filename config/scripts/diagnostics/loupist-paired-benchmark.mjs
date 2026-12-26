import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { _electron as electron } from 'playwright-core'
import { knowledgeAddonPath } from '../../../src/shared/loupist/knowledge-addon-path.ts'
import { getSharedDevUserDataPath } from '../development/instance-isolation/dev-instance-isolation.mjs'

const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    candidate: { type: 'string' },
    'baseline-sha': { type: 'string' },
    'candidate-sha': { type: 'string' },
    pairs: { type: 'string', default: '5' },
    'settle-ms': { type: 'string', default: '5000' },
    'sample-ms': { type: 'string', default: '10000' }
  }
})
const pairs = Number(values.pairs)
const settleMs = Number(values['settle-ms'])
const sampleMs = Number(values['sample-ms'])
assert.ok(
  [pairs, settleMs, sampleMs].every((n) => Number.isSafeInteger(n) && n > 0),
  'Expected positive pairs and durations'
)
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

function target(side) {
  assert.ok(values[side], `Missing --${side} <built checkout>`)
  const root = realpathSync.native(values[side])
  const require = createRequire(join(root, 'package.json'))
  assert.equal(require('./package.json').name, 'loupist')
  const main = join(root, 'out/main/main-runtime.js')
  assert.ok(
    readFileSync(main, 'utf8').includes('ORCA_BACKGROUND_LAUNCH'),
    'Rebuild the desktop before measuring'
  )
  const digest = values[`${side}-sha`]
  if (['darwin', 'win32'].includes(process.platform)) {
    assert.match(
      digest ?? '',
      /^[0-9a-f]{64}$/,
      `Supply --${side}-sha from the matching Knowledge build`
    )
    assert.equal(sha256(join(root, knowledgeAddonPath(process.platform, process.arch))), digest)
  }
  return {
    side,
    root,
    digest,
    executablePath: require('electron'),
    mainSha256: sha256(main),
    rendererSha256: sha256(join(root, 'out/renderer/index.html'))
  }
}

function environment(home, digest) {
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(path|systemroot|windir|temp|tmp|tmpdir|display|xauthority|wayland_display|xdg_runtime_dir|lang|shell|user|logname)$/i.test(
          key
        )
      )
    ),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    NODE_ENV: 'development',
    ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_STARTUP_DIAGNOSTICS: '1',
    ORCA_COMPUTER_MACOS_SIGN_IDENTITY: '-',
    CSC_NAME: '-',
    ...(digest ? { LOUPIST_DEV_KNOWLEDGE_SHA256: digest } : {})
  }
  if (process.platform === 'win32') {
    for (const dir of [env.APPDATA, env.LOCALAPPDATA]) {
      mkdirSync(dir, { recursive: true })
    }
  }
  return { ...env, LOUPIST_USER_DATA_PATH: getSharedDevUserDataPath(env) }
}

async function metrics(desktop, profile) {
  const state = await desktop.evaluate(({ app, BaseWindow }) => ({
    home: app.getPath('home'),
    profile: app.getPath('userData'),
    windows: BaseWindow.getAllWindows().map((w) => w.isVisible()),
    processes: app.getAppMetrics().map(({ pid, type, cpu, memory }) => ({
      pid,
      type,
      seconds: cpu.cumulativeCPUUsage,
      kib: memory.workingSetSize
    }))
  }))
  assert.equal(state.profile, profile)
  assert.equal(state.home, join(profile, 'home'))
  assert.ok(state.windows.length && !state.windows.some(Boolean), 'Expected only hidden windows')
  return state.processes
}

async function measure({ side, root, digest, executablePath, mainSha256, rendererSha256 }) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'lp-bench-')))
  let desktop
  try {
    const env = environment(home, digest)
    const profile = env.LOUPIST_USER_DATA_PATH
    const started = performance.now()
    desktop = await electron.launch({
      cwd: root,
      executablePath,
      env,
      args: [
        '--password-store=basic',
        '--use-mock-keychain',
        `--user-data-dir=${profile}`,
        root,
        ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])
      ]
    })
    const child = desktop.process()
    let hydrationMs
    let registered = false
    const lines = createInterface({ input: child.stderr })
    const output = createInterface({ input: child.stdout })
    output.on('line', (line) => {
      if (line.includes('[startup] Registered local knowledge services')) {
        registered = true
      }
    })
    lines.on('line', (line) => {
      const match = /^\[startup\] renderer-startup-hydration-done t=(\d+)/.exec(line)
      if (match) {
        hydrationMs ??= Number(match[1])
      }
    })
    while (!hydrationMs) {
      assert.ok(
        child.exitCode === null && !child.signalCode && performance.now() - started < 30000,
        'Desktop did not finish startup hydration'
      )
      await delay(10)
    }
    const launchToHydrationMs = Math.round(performance.now() - started)
    await delay(settleMs)
    const before = await metrics(desktop, profile)
    assert.ok(!digest || registered, 'Native Knowledge did not register')
    const idleStart = performance.now()
    await delay(sampleMs)
    const after = await metrics(desktop, profile)
    const elapsed = performance.now() - idleStart
    assert.equal(after.length, before.length, 'Process count changed during idle sample')
    const cpu = after.map(({ pid, type, seconds }) => {
      const previous = before.find((p) => p.pid === pid)
      assert.ok(previous, 'Process replaced during idle sample')
      const cpuMsPerSecond = ((seconds - previous.seconds) * 1e6) / elapsed
      assert.ok(Number.isFinite(cpuMsPerSecond) && cpuMsPerSecond >= 0)
      return { type, cpuMsPerSecond }
    })
    assert.ok(
      cpu.some((p) => p.type === 'Browser') && cpu.some((p) => p.type === 'Tab'),
      'Incomplete idle sample'
    )
    return {
      side,
      mainSha256,
      rendererSha256,
      knowledgeSha256: digest,
      hydrationMs,
      launchToHydrationMs,
      idleMs: Math.round(elapsed),
      cpuMsPerSecond: cpu.reduce((n, p) => n + p.cpuMsPerSecond, 0),
      workingSetKiB: after.reduce((n, p) => n + p.kib, 0),
      cpu
    }
  } finally {
    try {
      if (desktop) {
        const child = desktop.process()
        const deadline = setTimeout(() => child.kill('SIGKILL'), 10000)
        try {
          await desktop.close()
        } finally {
          clearTimeout(deadline)
        }
        assert.equal(child.exitCode, 0, 'Desktop did not shut down cleanly')
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

const sides = [target('baseline'), target('candidate')]
const samples = []
for (let pair = 1; pair <= pairs; pair++) {
  for (const side of sides) {
    samples.push({ pair, ...(await measure(side)) })
  }
  sides.reverse()
}
console.log(
  JSON.stringify(
    {
      platform: process.platform,
      arch: process.arch,
      os: release(),
      node: process.version,
      settleMs,
      sampleMs,
      samples
    },
    null,
    2
  )
)
