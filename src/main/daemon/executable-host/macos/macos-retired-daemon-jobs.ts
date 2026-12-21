import { join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { resolveDaemonUnixSocketPath } from '../../endpoint/publication/daemon-socket-endpoint-path'
import {
  getDaemonPidPath,
  getDaemonSocketPath,
  getDaemonTokenPath
} from '../../launch/daemon-spawner'
import { PROTOCOL_VERSION } from '../../protocol/daemon-protocol-version'
import { macDaemonJobLabel } from './macos-daemon-job-label'

export type RetiredMacDaemonJob = {
  service: string
  protocolVersion: number
  labelSuffix?: string
  pid: number
  launchNonce: string
  socketPath: string
  pidPath: string
  canonicalSocketPath: string
  canonicalTokenPath: string
  canonicalPidPath: string
}

async function launchctl(args: string[]): Promise<string | null> {
  const result = await runProcess({
    program: '/bin/launchctl',
    args,
    timeoutMs: 3_000,
    maxOutputBytes: 128 * 1024
  })
  if (
    args[0] === 'print' &&
    result.code === 113 &&
    !result.timedOut &&
    !result.outputTruncated &&
    result.stderr.includes('Could not find service') &&
    !/Operation not permitted|Permission denied/i.test(result.stderr)
  ) {
    return null
  }
  if (result.code !== 0 || result.timedOut || result.outputTruncated) {
    throw new Error('Could not inspect macOS terminal services for restart recovery')
  }
  return result.stdout
}

// Before 0.3.8 Loupist used upstream's prefix. The profile hash still identifies this installation.
function jobLabels(userDataPath: string, version: number, suffix?: string): string[] {
  const current = macDaemonJobLabel(userDataPath, version, suffix)
  return [current, current.replace('ai.loupist.desktop.terminal.', 'com.stablyai.orca.terminal.')]
}

export async function listMacPrimaryDaemonJobLabels(userDataPath: string): Promise<string[]> {
  const labels = await listMacSuffixedDaemonJobLabels(userDataPath, /^([1-9]\d*)$/)
  if (labels.length > 32) {
    throw new Error('Too many macOS terminal services to recover safely')
  }
  return labels
}

/** Lists profile-scoped Rust launchd labels (`<prefix><ver>.rust` and `<prefix><ver>.rust.<nonce>`). */
export async function listMacRustDaemonJobLabels(userDataPath: string): Promise<string[]> {
  return listMacSuffixedDaemonJobLabels(userDataPath, /^([1-9]\d*)\.rust(?:\.[a-zA-Z0-9]{1,16})?$/)
}

/** Lists profile-scoped relay launchd labels (`<prefix><ver>.relay`). */
export async function listMacRelayDaemonJobLabels(userDataPath: string): Promise<string[]> {
  return listMacSuffixedDaemonJobLabels(userDataPath, /^([1-9]\d*)\.relay$/)
}

/** Lists profile-scoped same-protocol handover launchd labels (`<prefix><ver>.primary-ho`). */
export async function listMacHandoverDaemonJobLabels(userDataPath: string): Promise<string[]> {
  return listMacSuffixedDaemonJobLabels(userDataPath, /^([1-9]\d*)\.primary-ho$/)
}

async function listMacSuffixedDaemonJobLabels(
  userDataPath: string,
  suffixPattern: RegExp
): Promise<string[]> {
  const prefixes = jobLabels(userDataPath, 0).map((label) => label.slice(0, -1))
  const labels = new Set<string>()
  for (const line of (await launchctl(['list']))?.split('\n') ?? []) {
    const label = line.trim().split(/\s+/)[2]
    const prefix = prefixes.find((candidate) => label?.startsWith(candidate))
    if (!prefix || !label) {
      continue
    }
    const suffix = label.slice(prefix.length)
    const match = suffixPattern.exec(suffix)
    if (!match) {
      continue
    }
    const version = Number(match[1])
    if (Number.isSafeInteger(version) && version <= PROTOCOL_VERSION) {
      labels.add(label)
    }
  }
  return [...labels]
}

/** Validate endpoint identity from structured launchctl arguments rather than lossy argv text. */
export async function readMacDaemonRecoveryJob(
  userDataPath: string,
  runtimeDir: string,
  protocolVersion: number,
  labelSuffix?: string,
  targetService?: string
): Promise<RetiredMacDaemonJob | null> {
  if (
    !Number.isSafeInteger(protocolVersion) ||
    protocolVersion < 1 ||
    protocolVersion > PROTOCOL_VERSION
  ) {
    return null
  }
  const services = jobLabels(userDataPath, protocolVersion, labelSuffix).map(
    (label) => `gui/${process.getuid?.()}/${label}`
  )
  const service = targetService ?? services[0]
  if (!services.includes(service)) {
    return null
  }
  const output = await launchctl(['print', service])
  if (!output || !/^\tstate = running$/m.test(output)) {
    return null
  }
  const pid = Number(/^\tpid = (\d+)$/m.exec(output)?.[1])
  const block = /^\targuments = \{\n((?:\t\t[^\n]*\n)+)\t\}$/m.exec(output)?.[1]
  const args =
    block
      ?.split('\n')
      .filter(Boolean)
      .map((line) => line.slice(2)) ?? []
  const argument = (flag: string): string | undefined =>
    args.filter((value) => value === flag).length === 1 ? args[args.indexOf(flag) + 1] : undefined
  const canonicalSocketPath = getDaemonSocketPath(runtimeDir, protocolVersion)
  const canonicalTokenPath = getDaemonTokenPath(runtimeDir, protocolVersion)
  const canonicalPidPath = getDaemonPidPath(runtimeDir, protocolVersion)
  const launchNonce = argument('--launch-nonce')
  const argSocket = argument('--socket')
  const argToken = argument('--token')
  const argPid = argument('--pid-record')
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    !launchNonce ||
    launchNonce.startsWith('--') ||
    !args.includes('--login-session-watch') ||
    !argSocket ||
    !argToken ||
    !argPid
  ) {
    return null
  }
  const matchesCanonical =
    argSocket === canonicalSocketPath &&
    argToken === canonicalTokenPath &&
    argPid === canonicalPidPath
  const stagingMatch = /\.ho-([0-9a-f]{8})\.tok$/.exec(argToken)
  const stagingId = stagingMatch?.[1]
  const matchesStaging =
    stagingId !== undefined &&
    argToken === join(runtimeDir, `.ho-${stagingId}.tok`) &&
    argPid === join(runtimeDir, `.ho-${stagingId}.pid`) &&
    argSocket === resolveDaemonUnixSocketPath(runtimeDir, `.ho-${stagingId}.sock`)
  if (!matchesCanonical && !matchesStaging) {
    return null
  }
  return {
    service,
    protocolVersion,
    ...(labelSuffix ? { labelSuffix } : {}),
    pid,
    launchNonce,
    socketPath: argSocket,
    pidPath: argPid,
    canonicalSocketPath,
    canonicalTokenPath,
    canonicalPidPath
  }
}
