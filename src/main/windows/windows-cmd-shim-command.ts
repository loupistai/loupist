import { win32 } from 'node:path'
import { overlayEnvironmentVariables } from '../../shared/shell/launch/environment-overlay'
import { resolveCommandOnLocalPath } from '../command-path/command-path-resolver'

// npm's launchers are .cmd shims on Windows, which an agent CLI can only start through cmd.
const WINDOWS_CMD_SHIMS = new Set(['npx', 'npm', 'pnpm', 'pnpx', 'yarn'])
const CMD_SPECIAL = /[&|<>^()%]/

/**
 * The arguments for `cmd /c <shim>` as config for a CLI that spawns through libuv (Node, Bun). cmd
 * reads the line twice (its own, then the shim's %*), so a special character outside quotes is
 * escaped twice; inside quotes `^` is literal. cmd toggles on every quote, even libuv's `\"`, and an
 * odd count carries into the next argument. A `%VAR%` inside quotes still expands: cmd can't escape it.
 */
export function cmdShimArguments(args: readonly string[]): string[] {
  let quoted = false
  return args.map((arg) => {
    const wrapped = arg === '' || /[ \t"]/.test(arg)
    if (wrapped) {
      quoted = !quoted
    }
    let escaped = ''
    for (const char of arg) {
      if (char === '"') {
        quoted = !quoted
      }
      escaped += !quoted && CMD_SPECIAL.test(char) ? `^^^${char}` : char
    }
    if (wrapped) {
      quoted = !quoted
    }
    return escaped
  })
}

type CommandServer = { command: string; args: readonly string[] }

export function windowsShim({ command, args }: CommandServer): 'unsafe' | 'batch' | undefined {
  const name = win32.basename(command).toLowerCase()
  const batch =
    (command.toLowerCase() === name || (win32.isAbsolute(command) && !/[\\/]$/.test(command))) &&
    /\.(cmd|bat)$/.test(name) &&
    WINDOWS_CMD_SHIMS.has(name.slice(0, -4))
  if (!WINDOWS_CMD_SHIMS.has(command.toLowerCase()) && !batch) {
    return undefined
  }
  if (
    /[&|<>^"%!\r\n]/.test(command) ||
    (!/[ \t]/.test(command) && /[(),;=]/.test(command)) ||
    args.some((arg) => /["%!\r\n]/.test(arg))
  ) {
    return 'unsafe'
  }
  return 'batch'
}

export const UNSAFE_SHIM = 'Loupist cannot safely pass this command to a Windows batch launcher.'

/** A command server's program and args as a CLI that starts it with Node's spawn can run it. */
export async function cmdShimmedCommand(
  server: { command: string; args: readonly string[]; env?: Record<string, string> },
  platform: NodeJS.Platform = process.platform
): Promise<{ command: string; args: string[] }> {
  const { command, args } = server
  const shim = platform === 'win32' && windowsShim(server)
  if (!shim) {
    return { command, args: [...args] }
  }
  // Standalone pnpm and Scoop install an .exe. cmd reads its line once, so the shim's
  // double escape would corrupt it. It needs no cmd.
  if (
    WINDOWS_CMD_SHIMS.has(command.toLowerCase()) &&
    (shim === 'unsafe' || args.some((arg) => CMD_SPECIAL.test(arg)))
  ) {
    const env = overlayEnvironmentVariables(process.env, server.env, platform)
    const program = await resolveCommandOnLocalPath(command, { platform, env })
    if (program && /\.(exe|com)$/i.test(program)) {
      return { command: program, args: [...args] }
    }
  }
  if (shim === 'unsafe') {
    return {
      command: 'cmd',
      args: ['/d', '/v:off', '/s', '/c', `echo ${UNSAFE_SHIM} 1>&2 & exit /b 1`]
    }
  }
  const prefix = /[ \t]/.test(command) ? ['@'] : []
  return {
    command: 'cmd',
    args: ['/d', '/v:off', '/c', ...prefix, command, ...cmdShimArguments(args)]
  }
}
