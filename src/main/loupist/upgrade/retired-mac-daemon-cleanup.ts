import { runProcess } from '@orca/process-host'
import { macDaemonJobLabel } from '../../daemon/executable-host/macos/macos-daemon-job-label'
import { releaseMacDaemonJob } from '../../daemon/executable-host/macos/macos-daemon-job-state'
import { PROTOCOL_VERSION } from '../../daemon/protocol/daemon-protocol-version'

const LEGACY_PREFIX = 'com.stablyai.orca.terminal.'
const CURRENT_PREFIX = 'ai.loupist.desktop.terminal.'

// Pre-0.3.8 Loupist jobs used the upstream prefix with the same profile hash.
export function legacyMacDaemonLabel(current: string): string | undefined {
  return current.startsWith(CURRENT_PREFIX)
    ? LEGACY_PREFIX + current.slice(CURRENT_PREFIX.length)
    : undefined
}

export async function listLegacyMacDaemonJobLabels(userDataPath: string) {
  const prefix = legacyMacDaemonLabel(macDaemonJobLabel(userDataPath, 0).slice(0, -1))
  if (!prefix) {
    return []
  }
  const result = await runProcess({
    program: '/bin/launchctl',
    args: ['list'],
    timeoutMs: 3_000,
    maxOutputBytes: 128 * 1024
  })
  if (result.code !== 0 || result.timedOut || result.outputTruncated) {
    throw new Error('Could not inspect legacy macOS terminal services')
  }
  const jobs = new Map<string, { label: string; version: number; suffix?: string }>()
  for (const line of result.stdout.split('\n')) {
    const label = line.trim().split(/\s+/)[2]
    if (!label?.startsWith(prefix)) {
      continue
    }
    const match = /^([1-9]\d*)(?:\.(primary-ho|relay|rust(?:\.[a-zA-Z0-9]{1,16})?))?$/.exec(
      label.slice(prefix.length)
    )
    if (match && Number(match[1]) <= PROTOCOL_VERSION) {
      jobs.set(label, { label, version: Number(match[1]), suffix: match[2] })
    }
  }
  if (jobs.size > 32) {
    throw new Error('Too many legacy macOS terminal services to recover safely')
  }
  return [...jobs.values()]
}

// Healthy and unverifiable services must keep their sessions across an upgrade.
export async function releaseStoppedLegacyMacDaemonJobs(userDataPath: string, waitMs = 0) {
  const jobs = await listLegacyMacDaemonJobLabels(userDataPath)
  const deadline = Date.now() + waitMs
  for (const { label } of jobs) {
    await releaseMacDaemonJob(`gui/${process.getuid?.()}/${label}`, deadline)
  }
}
