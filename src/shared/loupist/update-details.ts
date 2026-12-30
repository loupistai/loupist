import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LifecycleFailure, LoupistUpdateMode, LoupistUpdateState } from './updates'

export type UpdateDiagnosticStage =
  | 'startup'
  | 'check'
  | 'download'
  | 'preflight'
  | 'shipit'
  | 'stage'
  | 'checkpoint'
  | 'commit'
  | 'handoff'

export type UpdateDiagnosticReason =
  | LifecycleFailure
  | 'locked'
  | 'owner-live'
  | 'installer-running'
  | 'installer-unknown'
  | 'rate-limited'
  | 'not-modified'

export type RedactedUpdateDiagnosticSummary = {
  appVersion?: string
  platform?: string
  arch?: string
  channel?: LoupistUpdateState['channel']
  status?: LoupistUpdateState['status']
  mode?: LoupistUpdateMode
  canCheck?: boolean
  canInstall?: boolean
  targetVersion?: string
  stage?: UpdateDiagnosticStage
  reason?: UpdateDiagnosticReason
  errno?: string
  attempt?: number
  submitted?: boolean
  installOnQuit?: boolean
  retryAfterAt?: number
  blockerKinds?: readonly ('window' | 'server' | 'browser' | 'unknown')[]
}

const ALLOWED_PLATFORMS = new Set(['darwin', 'win32', 'linux'])
const ALLOWED_ARCHES = new Set(['arm64', 'x64', 'ia32', 'arm'])
const ALLOWED_CHANNELS = new Set(['disabled', 'store', 'nsis', 'mac'])
const ALLOWED_STATUSES = new Set([
  'idle',
  'checking',
  'current',
  'available',
  'downloading',
  'ready',
  'restarting',
  'uncertain',
  'error'
])
const ALLOWED_MODES = new Set(['manual', 'notify', 'auto-download'])
const ALLOWED_STAGES = new Set([
  'startup',
  'check',
  'download',
  'preflight',
  'shipit',
  'stage',
  'checkpoint',
  'commit',
  'handoff'
])
const ALLOWED_REASONS = new Set([
  'order-review',
  'order-submit',
  'draft-commit',
  'mcp-review',
  'instance',
  'probe',
  'writable',
  'signature',
  'replaced',
  'artifact',
  'checkpoint',
  'busy',
  'changed',
  'saving',
  'parking',
  'restore',
  'shipit',
  'handoff',
  'interrupted',
  'uncertain',
  'download',
  'check',
  'store-check',
  'store-open',
  'preferences',
  'unexpected',
  'locked',
  'owner-live',
  'installer-running',
  'installer-unknown',
  'rate-limited',
  'not-modified'
])
const ALLOWED_BLOCKER_KINDS = new Set(['window', 'server', 'browser', 'unknown'])
const EVENT_LINE_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z [a-z-]{2,48}( \d{1,9})?$/

export function isUpdateDiagnosticReason(value: string): value is UpdateDiagnosticReason {
  return ALLOWED_REASONS.has(value)
}

export function formatRedactedUpdateDiagnostics(
  summary: RedactedUpdateDiagnosticSummary,
  events: readonly string[]
): string {
  const lines: string[] = []
  const add = (key: string, value: string | boolean | number | undefined): void => {
    if (value !== undefined) {
      lines.push(`${key}: ${String(value)}`)
    }
  }
  if (summary.appVersion && /^[0-9A-Za-z.+-]{1,48}$/.test(summary.appVersion)) {
    add('appVersion', summary.appVersion)
  }
  if (summary.platform && ALLOWED_PLATFORMS.has(summary.platform)) {
    add('platform', summary.platform)
  }
  if (summary.arch && ALLOWED_ARCHES.has(summary.arch)) {
    add('arch', summary.arch)
  }
  if (summary.channel && ALLOWED_CHANNELS.has(summary.channel)) {
    add('channel', summary.channel)
  }
  if (summary.status && ALLOWED_STATUSES.has(summary.status)) {
    add('status', summary.status)
  }
  if (summary.mode && ALLOWED_MODES.has(summary.mode)) {
    add('mode', summary.mode)
  }
  if (typeof summary.canCheck === 'boolean') {
    add('canCheck', summary.canCheck)
  }
  if (typeof summary.canInstall === 'boolean') {
    add('canInstall', summary.canInstall)
  }
  if (
    summary.targetVersion &&
    /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/.test(summary.targetVersion)
  ) {
    add('targetVersion', summary.targetVersion)
  }
  if (summary.stage && ALLOWED_STAGES.has(summary.stage)) {
    add('stage', summary.stage)
  }
  if (summary.reason && ALLOWED_REASONS.has(summary.reason)) {
    add('reason', summary.reason)
  }
  if (summary.errno && /^[A-Z][A-Z0-9_]{1,24}$/.test(summary.errno)) {
    add('errno', summary.errno)
  }
  if (
    typeof summary.attempt === 'number' &&
    Number.isSafeInteger(summary.attempt) &&
    summary.attempt > 0
  ) {
    add('attempt', summary.attempt)
  }
  if (typeof summary.submitted === 'boolean') {
    add('submitted', summary.submitted)
  }
  if (typeof summary.installOnQuit === 'boolean') {
    add('installOnQuit', summary.installOnQuit)
  }
  if (
    typeof summary.retryAfterAt === 'number' &&
    Number.isFinite(summary.retryAfterAt) &&
    summary.retryAfterAt > 0
  ) {
    add('retryAfter', new Date(summary.retryAfterAt).toISOString())
  }
  if (summary.blockerKinds?.length) {
    const kinds = [...new Set(summary.blockerKinds.filter((k) => ALLOWED_BLOCKER_KINDS.has(k)))]
    if (kinds.length > 0) {
      add('blockerKinds', kinds.join(','))
    }
  }
  const safeEvents = events.filter((line) => EVENT_LINE_RE.test(line)).slice(-50)
  if (safeEvents.length > 0) {
    if (lines.length > 0) {
      lines.push('---')
    }
    lines.push(...safeEvents)
  }
  return lines.join('\n')
}

export async function updateDetails(root: string): Promise<string[]> {
  try {
    const directory = join(root, '.loupist-upgrades')
    const path = join(directory, 'lifecycle.log')
    if (!(await lstat(directory)).isDirectory()) {
      return []
    }
    const info = await lstat(path)
    if (!info.isFile() || info.size > 16 * 1024) {
      return []
    }
    return (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) => EVENT_LINE_RE.test(line))
      .slice(-50)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return []
    }
    throw error
  }
}
