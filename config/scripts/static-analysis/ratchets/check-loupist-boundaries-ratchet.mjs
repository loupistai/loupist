import { readFileSync, readdirSync } from 'node:fs'
import { join, sep } from 'node:path'

const locks =
  /User (?:study|template|script) is protected|This chart contains user edits|\bchangesHumanText\b/g
const retired = /\b(?:recoverLegacy|legacyStudies|userInstructed|aie\.result)\b/g
const focus =
  /\b(?:isFocused|focused|mainWindowWebContents)\s*(?:\?\.)?\s*\(\s*\)|!\s*isMainWindow\s*\(/g
const waits = /\bAtomics\s*(?:\.\s*wait|\[\s*['"]wait['"]\s*\])\s*\(/g
const visibility = /\b(?:ORCA_BACKGROUND_LAUNCH|macLocalQa)\b/g

// Launch propagation, isolated profile selection and the unpackaged updater fixture are not feature gates.
const launchUses = new Map([
  ['main/loupist/program-environment.ts', "'ORCA_BACKGROUND_LAUNCH'"],
  ['main/loupist/updates/rehearsal-policy.ts', "process.env.ORCA_BACKGROUND_LAUNCH !== '1' ||"],
  [
    'main/startup/profile-startup/mac-local-admission.ts',
    "const background = process.env.ORCA_BACKGROUND_LAUNCH === '1'"
  ],
  [
    'shared/app-lifecycle/identity/loupist-profile.ts',
    "requested === macLocalUserData(userInfo().homedir, env.ORCA_BACKGROUND_LAUNCH === '1')"
  ],
  [
    'main/startup/profile-startup/profile-state-recovery-preflight.ts',
    "process.env.ORCA_BACKGROUND_LAUNCH === '1' ||"
  ]
])
const presentation = new Set([
  'main/dock/unread-badge.ts',
  'main/ipc/notifications/notifications.ts',
  'main/startup/mac-local-build.ts',
  'main/startup/main-process-preflight-failure.ts',
  'main/startup/main-process-ready-foundation.ts',
  'main/startup/main-window/main-window-actions.ts',
  'main/startup/main-window/main-window-controller.ts',
  'main/startup/quit/relaunch-without-no-new-privs.ts',
  'main/window/desktop-integration/app-icon.ts',
  'shared/app-lifecycle/windows/hidden-window-frame-pump.ts'
])
const modal = new Set(['main/loupist/review-window.ts'])
let failures = 0
for (const file of readdirSync('src', { recursive: true })) {
  const path = file.split(sep).join('/')
  if (!/\.[cm]?[jt]sx?$/.test(path)) {
    continue
  }
  const source = readFileSync(join('src', file), 'utf8')
  const upgrade = path.startsWith('main/loupist/upgrade/')
  const domain =
    path.startsWith('main/loupist/') || path.startsWith('renderer/src/components/investment/')
  function check(pattern, reason, exempt) {
    for (const match of source.matchAll(pattern)) {
      const line = source
        .slice(
          source.lastIndexOf('\n', match.index) + 1,
          !source.includes('\n', match.index) ? undefined : source.indexOf('\n', match.index)
        )
        .trim()
      if (exempt?.(line)) {
        continue
      }
      console.error(
        `src/${path}:${source.slice(0, match.index).split('\n').length} ${reason} (${match[0]})`
      )
      failures++
    }
  }
  check(locks, 'Retired editing lock')
  if (!upgrade) {
    check(retired, 'Move compatibility conversions to offline upgrade')
  }
  if (domain && !modal.has(path)) {
    check(focus, 'Route to the actual workspace or sender')
  }
  if (path.startsWith('main/loupist/')) {
    check(
      waits,
      'Use a revocation signal',
      (line) => path === 'main/loupist/upgrade/worker.ts' && line === 'Atomics.wait(answer, 0, 0)'
    )
  }
  if (
    /\.(test|spec|test-fixture)\./.test(path) ||
    presentation.has(path) ||
    path.startsWith('main/window/activation/') ||
    path.startsWith('main/browser/electron-fixtures/') ||
    path === 'cli/skills/bundled-skill-guides.ts'
  ) {
    continue
  }
  check(
    visibility,
    'Background launch must not disable features',
    (line) =>
      line.startsWith('//') ||
      line.startsWith('*') ||
      line === launchUses.get(path) ||
      /^(?:(?:process\.)?env\.)?ORCA_BACKGROUND_LAUNCH(?: = |: )'1',?$/.test(line) ||
      line === "'ORCA_BACKGROUND_LAUNCH=1',"
  )
}
if (failures) {
  process.exitCode = 1
} else {
  console.log('Loupist storage, owner access and background launch checks passed.')
}
