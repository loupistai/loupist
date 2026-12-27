import { join } from 'node:path'
import { quotePosixShell } from '../../shared/shell/launch/shell-argument-quoting'
import { parseJsonWithoutByteOrderMark } from '../../shared/text/byte-order-mark'
import { isPlainRecord } from '../../shared/validation/plain-record'
import {
  readBoundedUserFile,
  removeContainedSubdirectoryFile,
  writeBoundedUserBytes
} from './antigravity-orca-home-config-sync'
import {
  createAntigravityManagedCommandMatcher,
  indexRawAntigravityBundleFields,
  removeInstalledConfig,
  removeManagedCommandsFromBundle
} from './hooks-json-bundle'

/** agy runs a hook in the folder holding its hooks.json, so each copied command first returns to the user's. */
function inUserFolder(command: string, folder: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') {
    return `cd ${quotePosixShell(folder)} || exit\n${command}`
  }
  // agy's `cmd /c` breaks nested quotes; `cd` takes spaces unquoted. agy expands only a leading `~`.
  const path = folder.replace(/[&^()]/g, '^$&')
  return `cd /d ${path}&& ${command.replace(/^~(?=[\\/]|$)/, '%USERPROFILE%')}`
}

// Only the matcher sees the translated path. Never take ownership of another app's source hooks.
function chatHookCandidate(command: string): string {
  const mapHookRoot = (text: string) =>
    text.replace(/(^|[\\/])\.orca(?=[\\/]agent-hooks[\\/])/g, '$1.loupist-desktop')
  return mapHookRoot(command).replace(
    /(-EncodedCommand\s+)([A-Za-z0-9+/=]+)$/i,
    (original: string, prefix: string, payload: string) => {
      const script = Buffer.from(payload, 'base64').toString('utf16le')
      const mapped = mapHookRoot(script)
      return mapped === script
        ? original
        : prefix + Buffer.from(mapped, 'utf16le').toString('base64')
    }
  )
}

function excludeUpstreamChatHooks(config: Record<string, unknown>, raw: string): void {
  const upstream = config['orca-status']
  if (!isPlainRecord(upstream)) {
    return
  }
  const matches = createAntigravityManagedCommandMatcher()
  const { bundle, removed } = removeManagedCommandsFromBundle(
    upstream,
    (command) => {
      if (!command) {
        return false
      }
      const rawCommand = command.trim()
      const candidate = chatHookCandidate(rawCommand)
      return candidate !== rawCommand && matches(candidate)
    },
    indexRawAntigravityBundleFields(raw, 'orca-status')
  )
  if (!removed) {
    return
  }
  if (Object.keys(bundle).length === 0) {
    delete config['orca-status']
  } else {
    config['orca-status'] = bundle
  }
}

export function antigravityChatHooksJson(
  raw: string,
  folder: string,
  platform: NodeJS.Platform
): string {
  const config = parseJsonWithoutByteOrderMark(raw)
  if (!isPlainRecord(config)) {
    throw new Error('hooks.json is not an object')
  }
  removeInstalledConfig(config, raw) // chats report status over ACP
  excludeUpstreamChatHooks(config, raw)
  return JSON.stringify(config, (key, value: unknown) =>
    key.toLowerCase() === 'command' && typeof value === 'string' && value
      ? inUserFolder(value, folder, platform)
      : value
  )
}

/** Never fails the launch; a missing or broken file leaves the chat without hooks, as in a terminal. */
export async function copyAntigravityUserHooks(
  chatHome: string,
  userHome: string,
  assertCurrent?: () => void
): Promise<void> {
  const folder = join(userHome, '.gemini', 'config')
  try {
    const bytes = await readBoundedUserFile(join(folder, 'hooks.json'))
    if (bytes) {
      const json = antigravityChatHooksJson(bytes.toString('utf8'), folder, process.platform)
      await writeBoundedUserBytes(
        chatHome,
        'config',
        'hooks.json',
        Buffer.from(json),
        assertCurrent
      )
      return
    }
  } catch (error) {
    assertCurrent?.()
    // A JSON error quotes the file, which may hold secrets.
    console.warn(
      '[antigravity] user hooks not copied into the chat home:',
      error instanceof SyntaxError ? 'invalid JSON' : error
    )
  }
  await removeContainedSubdirectoryFile(chatHome, 'config', 'hooks.json', assertCurrent).catch(
    (error: unknown) => {
      assertCurrent?.()
      console.warn('[antigravity] old user hooks kept in the chat home:', error)
    }
  )
}
