import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { runProcess } from '@orca/process-host'
import { expect, it, vi } from 'vitest'
import { readMacDaemonRecoveryJob } from '../../daemon/executable-host/macos/macos-retired-daemon-jobs'
import {
  getDaemonPidPath,
  getDaemonSocketPath,
  getDaemonTokenPath
} from '../../daemon/launch/daemon-spawner'
import {
  listLegacyMacDaemonJobLabels,
  releaseStoppedLegacyMacDaemonJobs
} from './retired-mac-daemon-cleanup'

vi.mock('@orca/process-host', async (original) => ({
  ...(await original<object>()),
  runProcess: vi.fn()
}))

const profile = resolve('fixture-profile')
const hash = createHash('sha256').update(profile).digest('hex').slice(0, 16)
const prefix = `com.stablyai.orca.terminal.${hash}.v`
const primary = `${prefix}69`
const ok = { code: 0, signal: null, stderr: '', timedOut: false }

it('recovers only exact pre-0.3.8 services with the same profile, protocol and launch endpoints', async () => {
  const labels = [
    primary,
    primary,
    `${primary}.primary-ho`,
    `${primary}.relay`,
    `${primary}.rust.0a1`,
    `${prefix}999`,
    `${primary}.rust.bad.suffix`,
    `${primary}.unrelated`,
    primary.replace(hash, 'ffffffffffffffff')
  ]
  vi.mocked(runProcess).mockResolvedValueOnce({
    ...ok,
    stdout: labels.map((label) => `-\t0\t${label}`).join('\n')
  })
  const found = await listLegacyMacDaemonJobLabels(profile)
  expect(found.map((job) => job.label)).toEqual([
    primary,
    `${primary}.primary-ho`,
    `${primary}.relay`,
    `${primary}.rust.0a1`
  ])
  const service = `gui/${process.getuid?.()}/${primary}`
  const runtime = resolve('fixture-runtime')
  const args = [
    '--socket',
    getDaemonSocketPath(runtime, 69),
    '--token',
    getDaemonTokenPath(runtime, 69),
    '--pid-record',
    getDaemonPidPath(runtime, 69),
    '--login-session-watch',
    '--launch-nonce',
    'legacy-nonce'
  ]
  const stdout = `\tstate = running\n\tpid = 12345\n\targuments = {\n\t\t${args.join('\n\t\t')}\n\t}\n`
  vi.mocked(runProcess).mockResolvedValue({ ...ok, stdout })
  const read = (dir: string, target: string) =>
    readMacDaemonRecoveryJob(profile, dir, 69, undefined, target)
  expect(await read(runtime, service)).toMatchObject({
    service,
    pid: 12345,
    launchNonce: 'legacy-nonce'
  })
  expect(await read(runtime, service.replace(hash, 'ffffffffffffffff'))).toBeNull()
  expect(await read(resolve('other-runtime'), service)).toBeNull()
})

it('retires only a confirmed stopped legacy job after upgrade', async () => {
  const domain = `gui/${process.getuid?.()}/`
  const states = new Map([
    [domain + primary, 'running'],
    [`${domain}${primary}.relay`, 'not running'],
    [`${domain}${primary}.rust`, 'unknown'],
    [`${domain}${prefix}999`, 'not running'],
    [`${domain}${primary.replace(hash, 'ffffffffffffffff')}`, 'not running']
  ])
  const remaining = new Map(states)
  vi.mocked(runProcess).mockImplementation(async ({ args }) => {
    const [action, service] = args ?? []
    if (action === 'list') {
      const labels = [...remaining.keys()].map((key) => key.slice(domain.length))
      return { ...ok, stdout: labels.map((label) => `-\t0\t${label}`).join('\n') }
    }
    if (action === 'bootout') {
      remaining.delete(service)
      return { ...ok, stdout: '' }
    }
    return remaining.has(service)
      ? { ...ok, stdout: `\tstate = ${remaining.get(service)}\n` }
      : { ...ok, code: 113, stdout: '', stderr: 'Could not find service' }
  })
  await releaseStoppedLegacyMacDaemonJobs(profile)
  states.delete(`${domain}${primary}.relay`)
  expect(remaining).toEqual(states)
})
