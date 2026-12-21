import { existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import {
  currentWorkerEntryLayout,
  resolveDevCheckoutRoot
} from '../../worker-threads/worker-thread-entry-path'

export function resolveMacOSComputerUseAppPath(): string | null {
  const override = process.env.ORCA_COMPUTER_MACOS_HELPER_APP_PATH
  if (override && existsSync(override)) {
    return override
  }

  return appPaths().find((candidate) => candidate && existsSync(candidate)) ?? null
}

export async function resolvePermissionHelperForShutdown() {
  const override = process.env.ORCA_COMPUTER_MACOS_HELPER_APP_PATH
  for (const path of override ? [override, ...appPaths()] : appPaths()) {
    if (
      await access(path).then(
        () => true,
        () => false
      )
    ) {
      return path
    }
  }
  return null
}

function appPaths() {
  const layout = currentWorkerEntryLayout(__dirname)
  const packaged = layout.resourcesPath
    ? [join(layout.resourcesPath, 'Loupist Computer Use.app')]
    : []
  // Resolve dev builds from the bundle dir (never process.cwd()), and omit them in packaged builds.
  const checkoutRoot = resolveDevCheckoutRoot(layout)
  const dev = checkoutRoot
    ? [join(checkoutRoot, 'native/computer-use-macos/.build/release/Loupist Computer Use.app')]
    : []
  return [...packaged, ...dev]
}

export function resolveMacOSComputerUseExecutablePath(): string | null {
  const appPath = resolveMacOSComputerUseAppPath()
  if (!appPath) {
    return null
  }
  const executablePath = join(appPath, 'Contents', 'MacOS', 'loupist-computer-use-macos')
  return existsSync(executablePath) ? executablePath : null
}
