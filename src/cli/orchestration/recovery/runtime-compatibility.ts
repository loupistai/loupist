import { basename } from 'node:path'
import { RuntimeClientError } from '../../runtime/connection/types'

// A packaged launcher and a shared tool process publish ORCA_CLI_COMMAND as their executable's path.
function compatibilityCommand(raw: string | undefined): 'loupist' | 'loupist-dev' | undefined {
  const name = basename((raw ?? '').trim().replaceAll('\\', '/'))
    .replace(/\.(exe|cmd)$/i, '')
    .toLowerCase()
  if (name === 'orca-dev' || name === 'loupist-dev') {
    return 'loupist-dev'
  }
  return ['loupist', 'orca', 'orca-ide'].includes(name) ? 'loupist' : undefined
}

export function resolveCompatibilityCliCommand(): 'loupist' | 'loupist-dev' {
  return compatibilityCommand(process.env.ORCA_CLI_COMMAND) ?? resolveInvokedCliCommand()
}

export function resolvePackagedWindowsCompatibilityCommand(): 'loupist' | undefined {
  if (process.env.ORCA_WINDOWS_PACKAGED_CLI_LAUNCHER !== '1') {
    return undefined
  }
  const command = compatibilityCommand(process.env.ORCA_CLI_COMMAND)
  if (command === 'loupist') {
    return command
  }
  throw new RuntimeClientError(
    'invalid_argument',
    'The packaged Loupist launcher did not provide a valid resume command. No question was created.'
  )
}

export async function flushOrchestrationStdout(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write('', (error) => {
      if (error) {
        reject(error)
      } else {
        resolve()
      }
    })
  })
}

export function isDevCliInvocation(): boolean {
  return (
    process.env.ORCA_DEV_CLI_INVOCATION === '1' ||
    (process.env.ORCA_USER_DATA_PATH?.includes('loupist-dev') ?? false)
  )
}

export function resolveInvokedCliCommand(): 'loupist' | 'loupist-dev' {
  return isDevCliInvocation() ? 'loupist-dev' : 'loupist'
}

// Command lines only: leaves `name:orca`, paths, `orca://`, `orca-ide` and quoted `orca` names intact.
const CLI_COMMAND_WORD = /(^|[\s`(])(?:orca|loupist)(?=\s|$)/gm
// Skip whole quoted flag values (e.g. `--environment 'run orca dev'`) so no alternative rewrites inside them.
const NEXT_STEP_CLI_COMMAND_SEGMENT =
  /((?:^|[\s(`])--?[a-zA-Z0-9][-\w]*[=\s](?:'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*"))|(^|[`$']\s*|\b[Rr]un:?\s+)(?:orca|loupist)(?=\s|$)/gm

export function withInvokedCliCommand(text: string): string {
  const command = resolveInvokedCliCommand()
  return text.replace(CLI_COMMAND_WORD, (_match, prefix: string) => `${prefix}${command}`)
}

export function withInvokedCliCommandInNextStep(text: string): string {
  const command = resolveInvokedCliCommand()
  return text.replace(
    NEXT_STEP_CLI_COMMAND_SEGMENT,
    (match, flagValue: string | undefined, prefix: string | undefined) =>
      flagValue !== undefined ? match : `${prefix ?? ''}${command}`
  )
}

export function withInvokedCliCommandInErrorData(data: unknown): unknown {
  if (!data || typeof data !== 'object') {
    return data
  }
  const result =
    'command' in data &&
    typeof data.command === 'string' &&
    /^(?:orca|loupist)(?=\s|$)/.test(data.command)
      ? { ...data, command: data.command.replace(/^\S+/, resolveInvokedCliCommand()) }
      : data
  if (!('nextSteps' in data) || !Array.isArray(data.nextSteps)) {
    return result
  }
  return {
    ...result,
    nextSteps: data.nextSteps.map((step) =>
      typeof step === 'string' ? withInvokedCliCommandInNextStep(step) : step
    )
  }
}
