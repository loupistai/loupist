import type { lstatSync, Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import product from './loupist-product.json'

export function loupistAppData(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support')
  }
  if (platform === 'win32') {
    return env.APPDATA || join(home, 'AppData', 'Roaming')
  }
  return env.XDG_CONFIG_HOME || join(home, '.config')
}

export function macLocalUserData(nativeHome: string, background: boolean): string {
  return join(
    loupistAppData('darwin', nativeHome),
    background ? 'loupist-desktop-local-qa' : 'loupist-desktop-local'
  )
}

type ProfileKind = 'desktop' | 'dev' | 'server'

/** Launch inputs may select a Loupist profile, never an arbitrary directory or a linked profile. */
function profileEntries(appData: string, kind: ProfileKind, requested?: string) {
  // A bare slug would alias an older Loupist install on case-insensitive disks.
  const name = `${product.slug}-${kind}`
  const root = requested || join(appData, name)
  const parts = relative(appData, root).split(sep)
  const worktree =
    kind === 'dev' &&
    parts.length === 2 &&
    parts[0] === `${name}-wt` &&
    /^[a-f0-9]{10}$/.test(parts[1])
  if (
    !isAbsolute(appData) ||
    !isAbsolute(root) ||
    (!worktree && (parts.length !== 1 || parts[0] !== name))
  ) {
    throw new Error(`Refusing a profile outside the ${product.name} namespace`)
  }
  const path = resolve(root)
  const entries = worktree ? [join(appData, parts[0]), path] : [path]
  if (kind === 'dev') {
    entries.push(join(path, 'home'))
  }
  return { path, entries }
}

export function desktopProfileCandidate(appData: string): string {
  return profileEntries(appData, 'desktop').path
}

function assertDirectory(stat: Stats | undefined, label: string): void {
  if (stat && !stat.isDirectory()) {
    throw new Error(`Refusing a linked or invalid ${label}`)
  }
}

export function checkLoupistDirectorySync(
  path: string,
  inspect: typeof lstatSync,
  label = `${product.name} profile`
): void {
  assertDirectory(inspect(path, { throwIfNoEntry: false }), label)
}

export async function checkLoupistDirectory(
  path: string,
  label = `${product.name} profile`
): Promise<void> {
  const stat = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    throw error
  })
  assertDirectory(stat, label)
}

export async function loupistProfilePath(
  appData: string,
  kind: ProfileKind,
  requested?: string
): Promise<string> {
  const { path, entries } = profileEntries(appData, kind, requested)
  for (const entry of entries) {
    await checkLoupistDirectory(entry)
  }
  return path
}

// Electron must set both paths before yielding to ready. The standalone CLI also resolves synchronously.
export function loupistProfilePathSync(
  inspect: typeof lstatSync,
  appData: string,
  kind: ProfileKind,
  requested?: string
): string {
  const { path, entries } = profileEntries(appData, kind, requested)
  for (const entry of entries) {
    checkLoupistDirectorySync(entry, inspect)
  }
  return path
}

function cliProfileEntries(env: NodeJS.ProcessEnv, appData: string) {
  const dev = env.ORCA_DEV_CLI_INVOCATION === '1' || env.ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT === '1'
  if (
    env.LOUPIST_SERVER_DATA_PATH ||
    env.ORCA_USER_DATA_PATH === join(appData, `${product.slug}-server`) ||
    (env.LOUPIST_USER_DATA_PATH &&
      env.ORCA_USER_DATA_PATH &&
      env.LOUPIST_USER_DATA_PATH !== env.ORCA_USER_DATA_PATH)
  ) {
    throw new Error('Refusing inconsistent or server-only Loupist CLI identity')
  }
  const requested = env.LOUPIST_USER_DATA_PATH
  if (
    process.platform === 'darwin' &&
    !dev &&
    requested &&
    requested === env.ORCA_USER_DATA_PATH &&
    requested === macLocalUserData(userInfo().homedir, env.ORCA_BACKGROUND_LAUNCH === '1')
  ) {
    return { path: requested, entries: [requested] }
  }
  // A shell in a dev window has a private HOME. Keep the outer profile namespace pinned.
  const inside = dev && requested && homedir() === join(requested, 'home')
  const outer = inside && requested === env.ORCA_USER_DATA_PATH && env.LOUPIST_DEV_APP_DATA
  return profileEntries(
    outer || (inside ? loupistAppData(process.platform, userInfo().homedir, {}) : appData),
    dev ? 'dev' : 'desktop',
    env.LOUPIST_USER_DATA_PATH
  )
}

/** Offline helpers derive paths only. Launchers validate the directories before use. */
export function loupistCliProfileCandidate(env: NodeJS.ProcessEnv) {
  return cliProfileEntries(env, loupistAppData(process.platform, homedir(), env)).path
}

export function loupistCliProfile(
  inspect: typeof lstatSync,
  env: NodeJS.ProcessEnv,
  appData = loupistAppData(process.platform, homedir(), env)
): string {
  const { path, entries } = cliProfileEntries(env, appData)
  for (const entry of entries) {
    checkLoupistDirectorySync(entry, inspect)
  }
  return path
}
