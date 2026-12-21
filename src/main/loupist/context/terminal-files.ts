import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  openLocalRegularFile,
  readLocalFileBounded
} from '../../filesystem/local-file-io/local-regular-file-read'
import { removeTreeKeepingLinkTargets } from '../../opencode/opencode-instructions-config-dir'
import { listRegisteredPtys } from '../../memory/pty-registry'

const paneDigest = (pane: string) => createHash('sha256').update(pane).digest('hex').slice(0, 24)
const sweeps = new Map<string, Promise<void>>()

async function clearEarlierLaunches(root: string, daemon: boolean) {
  if (daemon) {
    const { isLocalPtyRegistryHydrated } = await import('../../memory/hydrate-local-pty-registry')
    if (!isLocalPtyRegistryHydrated()) {
      return
    }
  }
  const names = await readdir(root)
  const live = new Set(
    listRegisteredPtys().flatMap(({ paneKey, restoredPaneKey }) =>
      [paneKey, restoredPaneKey].flatMap((key) => (key ? [paneDigest(key)] : []))
    )
  )
  for (const name of names) {
    if (/^[a-f0-9]{24}-[a-zA-Z0-9]{6}$/.test(name) && !live.has(name.slice(0, 24))) {
      await removeTreeKeepingLinkTargets(join(root, name))
    }
  }
}

export async function terminalContextFolder(userData: string, pane: string, daemon = false) {
  const root = join(userData, 'terminal-context')
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) {
    throw new Error('Invalid Loupist terminal context folder')
  }
  // A daemon PTY can outlive the desktop. Keep its snapshot until a later run.
  if (!sweeps.has(root)) {
    sweeps.set(
      root,
      clearEarlierLaunches(root, daemon).catch(() => undefined)
    )
  }
  await sweeps.get(root)
  const directory = await mkdtemp(join(root, `${paneDigest(pane)}-`))
  return {
    directory,
    remove: () => removeTreeKeepingLinkTargets(directory),
    write: async (text: string, copilot = false) => {
      const folder = copilot ? join(directory, '.github', 'instructions') : directory
      if (copilot) {
        await mkdir(folder, { recursive: true, mode: 0o700 })
      }
      const file = join(folder, 'loupist.instructions.md')
      await writeFile(file, copilot ? `---\napplyTo: "**"\n---\n${text}\n` : text, {
        mode: 0o600,
        flag: 'wx'
      })
      return file
    }
  }
}

export async function configuredCodexInstructions(
  env: Record<string, string>,
  tokens: readonly string[],
  cwd?: string,
  selectedHome?: string | null
) {
  const home =
    selectedHome || env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), '.codex')
  const files = new Set([join(home, 'config.toml')])
  for (const [index, arg] of tokens.entries()) {
    if (arg === '--') {
      break
    }
    const match = /^(?:-p|--profile=)(.+)$/.exec(arg)
    const profile = arg === '-p' || arg === '--profile' ? tokens[index + 1] : match?.[1]
    if (profile) {
      if (!/^[\w.-]+$/.test(profile)) {
        return true
      }
      files.add(join(home, `${profile}.config.toml`))
    }
  }
  for (let current = cwd; current; current = dirname(current)) {
    files.add(join(current, '.codex', 'config.toml'))
    if (current === dirname(current)) {
      break
    }
  }
  for (const file of files) {
    const opened = await openLocalRegularFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error
      }
      return null
    })
    if (opened) {
      try {
        const config = await readLocalFileBounded(opened.handle, 4 * 1024 * 1024, opened.stats.size)
        if (
          /^\s*(?:[\w.'"-]+\.)?['"]?developer_instructions['"]?\s*=/m.test(config.toString('utf8'))
        ) {
          return true
        }
      } finally {
        await opened.handle.close()
      }
    }
  }
  return false
}
