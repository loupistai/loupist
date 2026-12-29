import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { ownedClaudeConfigDirs } from '../profiles/claude-keychain-paths'
import { readUserClaudeConfigDir } from '../profiles/claude-profile-paths'
import { getClaudeProfileRouter } from '../profiles/routing/claude-profile-installed-router'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  execSecurityCommand,
  isKeychainNotFoundError,
  requireProviderKeychainAccess
} from '../../macos-keychain/generic-password'
import { writeLargeKeychainPassword } from '../../macos-keychain/write-large-password'
import {
  detachKeychainApprovalRead,
  forgetKeychainApproval,
  needsKeychainApproval,
  readClaudeKeychainPassword,
  startKeychainApprovalRead
} from './keychain-approval-reads'

const ACTIVE_CLAUDE_SERVICE = 'Claude Code-credentials'
const KEYCHAIN_WRITE_TIMEOUT_MS = 15_000
// Leave headroom inside security(1)'s 4096-byte interactive line buffer.
const SECURITY_INTERACTIVE_MAX_BYTES = 4096 - 64
export async function readActiveClaudeKeychainCredentialsStrict(
  configDir?: string,
  batchAliases = false
): Promise<string | null> {
  if (!configDir) {
    return readClaudeKeychainPassword(claudeKeychainService(), getKeychainUser())
  }
  // Profile aliases must never fall back to System default credentials.
  let aliases = await claudeConfigDirKeychainAliases(configDir)
  if (aliases.length > 1 && basename(dirname(dirname(configDir))) === 'claude-profiles') {
    aliases = await ownedDirectories(configDir)
  }
  const services = aliases.map(claudeKeychainService)
  const account = getKeychainUser()
  if (batchAliases && services.length === 2 && !services.some(needsKeychainApproval)) {
    return readKeychainAliasInOneProcess(services[0], services[1], account)
  }
  for (const service of services) {
    const credentials = await readClaudeKeychainPassword(service, account)
    if (credentials) {
      return credentials
    }
  }
  return null
}

async function readKeychainAliasInOneProcess(
  service: string,
  alias: string,
  account: string
): Promise<string | null> {
  // Services are constants with hashed suffixes and account is allowlisted for the command input.
  const lookup = (name: string) => `find-generic-password -s "${name}" -a "${account}" -w\n`
  const marker = 'orca-keychain-lookup-complete'
  try {
    const { stdout } = await execSecurityCommand(['-i'], ({ stdin, stderr }) => {
      if (!stdin || !stderr) {
        throw new Error('Could not open macOS Keychain command streams.')
      }
      let status = ''
      const onStatus = (chunk: Buffer) => {
        status += chunk.toString()
        if (status.includes(`unknown command "${marker}"\n`)) {
          stderr.off('data', onStatus)
          // The marker follows the first result on stderr. Only a miss may try the alias.
          const missing = status.includes('find-generic-password: returned -25300\n')
          stdin.end(missing ? lookup(alias) : '\n')
        }
      }
      stdin.on('error', () => stderr.off('data', onStatus))
      stderr.on('data', onStatus)
      stdin.write(`${lookup(service)}${marker}\n`)
    })
    if (stdout.trim()) {
      return stdout.trim()
    }
  } catch (error) {
    // The exit status belongs to the alias. Earlier diagnostics describe the first lookup.
    if (error instanceof Error && 'code' in error && error.code === 44) {
      return null
    }
  }
  throw new Error('Could not read the macOS Keychain item for the Claude login.')
}

const KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/
const CLAUDE_CODE_FALLBACK_USER = 'claude-code-user'

function getKeychainUser(): string {
  // Match Claude 2.1+ fallback naming for invalid usernames, including SSO email addresses.
  let user: string
  try {
    user = process.env.USER || process.env.USERNAME || userInfo().username
  } catch {
    return CLAUDE_CODE_FALLBACK_USER
  }
  return KEYCHAIN_ACCOUNT_PATTERN.test(user) ? user : CLAUDE_CODE_FALLBACK_USER
}

export function claudeKeychainService(configDir?: string): string {
  if (!configDir) {
    return ACTIVE_CLAUDE_SERVICE
  }
  // Match Claude 2.1+ config-scoped Keychain naming.
  const suffix = createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)
  return `${ACTIVE_CLAUDE_SERVICE}-${suffix}`
}

async function claudeConfigDirKeychainAliases(configDir: string): Promise<string[]> {
  const aliases = [configDir]
  const missingSegments: string[] = []
  let existingPath = configDir
  while (true) {
    try {
      const canonical = join(await realpath(existingPath), ...missingSegments)
      if (canonical !== configDir) {
        aliases.push(canonical)
      }
      break
    } catch (error) {
      // Missing paths with parent traversal cannot prove an alias across symlinks.
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'ENOENT' ||
        configDir.split(/[\\/]/).includes('..')
      ) {
        break
      }
      try {
        // A broken symlink has no known canonical target; do not guess its alias.
        await lstat(existingPath)
        break
      } catch (missingError) {
        if (
          !(missingError instanceof Error) ||
          !('code' in missingError) ||
          missingError.code !== 'ENOENT'
        ) {
          break
        }
      }
      const parent = dirname(existingPath)
      if (parent === existingPath) {
        break
      }
      // Preserve canonical Keychain lookup without recreating a removed config directory.
      missingSegments.unshift(basename(existingPath))
      existingPath = parent
    }
  }
  return aliases
}

function ownedDirectories(configDir: string) {
  requireProviderKeychainAccess()
  return ownedClaudeConfigDirs(
    getAppEnvironment().getPath('userData'),
    configDir,
    homedir(),
    getClaudeProfileRouter()?.userConfigDir() ?? readUserClaudeConfigDir(process.env)
  )
}

function expandConfigDirSpellings(dirs: string[], userHome: string): string[] {
  const spellings = new Set<string>()
  for (const dir of dirs) {
    const trimmed = dir.replace(/[\\/]+$/, '')
    const rest = trimmed.startsWith(`${userHome}/`) ? trimmed.slice(userHome.length) : null
    for (const spelling of [trimmed, ...(rest ? [`~${rest}`, `$HOME${rest}`] : [])]) {
      spellings.add(spelling)
      spellings.add(`${spelling}/`)
    }
  }
  return [...spellings]
}

async function ownedServices(configDir: string) {
  const dirs = await ownedDirectories(configDir)
  return new Set(expandConfigDirSpellings(dirs, homedir()).map(claudeKeychainService))
}

async function deleteKeychainService(service: string, account: string): Promise<void> {
  try {
    await execSecurityCommand(['delete-generic-password', '-s', service, '-a', account])
  } catch (error) {
    if (!isKeychainNotFoundError(error)) {
      throw new Error('Could not remove the macOS Keychain item for the Claude login.')
    }
  }
  forgetKeychainApproval(service)
}

export async function cleanupClaudeCredentials(configDir: string): Promise<void> {
  await deleteClaudeKeychainCredentials(configDir).catch(() => {
    console.warn('[claude-accounts] Could not remove Claude Keychain credentials')
  })
}

export async function deleteClaudeKeychainCredentials(configDir: string): Promise<void> {
  if (process.platform !== 'darwin') {
    return
  }
  const services = await ownedServices(configDir)
  const account = getKeychainUser()
  for (const service of services) {
    await deleteKeychainService(service, account)
  }
}

/** Decode macOS `security -w` hex output when the stored value contains non-ASCII UTF-8 bytes. */
export function decodeKeychainPasswordText(raw: string): string {
  if (/^(?:[0-9a-f]{2})+$/i.test(raw) && !raw.trimStart().startsWith('{')) {
    const decoded = Buffer.from(raw, 'hex').toString('utf8')
    if (decoded.trimStart().startsWith('{')) {
      return decoded
    }
  }
  return raw
}

/** Read Keychain credentials across every spelling Claude CLI may have hashed for `configDir`. */
export async function readStagedClaudeCredentials(configDir: string) {
  const account = getKeychainUser()
  for (const service of await ownedServices(configDir)) {
    const credentials = await readClaudeKeychainPassword(service, account)
    if (credentials) {
      return decodeKeychainPasswordText(credentials)
    }
  }
  return null
}

/** Preserve each item's exact location so a rejected promotion restores even inactive aliases. */
export async function snapshotClaudeKeychainCredentials(configDir: string) {
  const dirs = await ownedDirectories(configDir)
  const entries = new Map<string, string>()
  const account = getKeychainUser()
  const services = new Set<string>()
  const locations = new Set([...dirs, ...expandConfigDirSpellings(dirs, homedir())])
  for (const dir of locations) {
    const service = claudeKeychainService(dir)
    if (services.has(service)) {
      continue
    }
    services.add(service)
    detachKeychainApprovalRead(service)
    const value = await readClaudeKeychainPassword(service, account)
    if (value) {
      entries.set(dir, decodeKeychainPasswordText(value))
    }
  }
  async function replace(dir: string, value: string | null, beforeWrite?: () => void) {
    requireProviderKeychainAccess()
    const service = claudeKeychainService(dir)
    if (!locations.has(dir)) {
      throw new Error('Unknown Claude credential location')
    }
    if (value === null) {
      beforeWrite?.()
      await deleteKeychainService(service, account)
    } else {
      await writeActiveClaudeKeychainCredentials(service, account, value, beforeWrite)
    }
  }
  return { entries, active: entries.get(configDir) ?? entries.get(dirs[1]) ?? null, replace }
}

function compactKeychainCredentials(credentials: string): string {
  try {
    return JSON.stringify(JSON.parse(credentials))
  } catch {
    return credentials
  }
}

const WRITE_FAILED = 'Could not update the macOS Keychain item for the Claude login.'

/** Write OAuth credentials to the config-scoped macOS Keychain item. */
async function writeActiveClaudeKeychainCredentials(
  service: string,
  account: string,
  credentials: string,
  beforeWrite?: () => void
): Promise<void> {
  if ([service, account].some((value) => /[\r\n"\\]/.test(value))) {
    throw new Error('The Claude macOS Keychain target is invalid.')
  }
  const payload = compactKeychainCredentials(credentials)
  const prefix = `add-generic-password -U -a "${account}" -s "${service}" -X `
  const commandBytes = Buffer.byteLength(prefix) + 2 * Buffer.byteLength(payload) + 1
  beforeWrite?.()
  let verified: string | null
  if (commandBytes > SECURITY_INTERACTIVE_MAX_BYTES) {
    const write = writeLargeKeychainPassword(service, account, payload, KEYCHAIN_WRITE_TIMEOUT_MS)
    verified = await startKeychainApprovalRead(
      service,
      account,
      write.catch(() => {
        throw new Error(WRITE_FAILED)
      })
    )
  } else {
    const command = `${prefix}${Buffer.from(payload, 'utf8').toString('hex')}\n`
    try {
      await execSecurityCommand(
        ['-i'],
        ({ stdin }) => {
          if (!stdin) {
            throw new Error('Could not open macOS Keychain command streams.')
          }
          stdin.on('error', () => {})
          stdin.end(command)
        },
        KEYCHAIN_WRITE_TIMEOUT_MS
      )
    } catch {
      throw new Error(WRITE_FAILED)
    }
    detachKeychainApprovalRead(service)
    verified = await readClaudeKeychainPassword(service, account)
  }
  if (!verified || decodeKeychainPasswordText(verified) !== payload) {
    throw new Error('Could not verify the updated macOS Keychain item for the Claude login.')
  }
}
