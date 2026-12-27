import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'

export const DEV_CLI_NOT_BUILT_HINT = "orca-dev: CLI not built yet. Run 'pnpm run build:cli' first."

const VALUE_FLAGS = new Set([
  '--environment',
  '--pairing-code',
  '--port',
  '--bind',
  '--pairing-address',
  '--project-root',
  '--data-root',
  '--command'
])
const RUNTIME_STARTING_COMMANDS = new Set(['serve', 'open'])

function escapeWindowsBatchValue(value) {
  // Why: cmd.exe expands %NAME% even inside quotes, so literal path percent signs must be doubled.
  return value.replaceAll('%', '%%')
}

function quotePosixShell(value) {
  // Why: single quotes keep $, backticks, and backslashes literal in bash.
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function isRuntimeStartingDevCliCommand(argv) {
  const commandPath = []
  let helpEnabled = false
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--reclaim-stale-lock' || token.startsWith('--reclaim-stale-lock=')) {
      return false
    }
    if (token === '--help') {
      helpEnabled = true
      continue
    }
    if (token.startsWith('--help=')) {
      helpEnabled = token.slice('--help='.length) !== 'false'
      continue
    }
    if (VALUE_FLAGS.has(token)) {
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        i += 1
      }
      continue
    }
    if (token.startsWith('--')) {
      continue
    }
    commandPath.push(token)
  }
  return !helpEnabled && commandPath.length === 1 && RUNTIME_STARTING_COMMANDS.has(commandPath[0])
}

function writeExecutableFileAtomically(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o700, flag: 'wx' })
    chmodSync(tempPath, 0o700)
    renameSync(tempPath, filePath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
}

function buildPosixDevCliWrapper({ userDataPath, electronExecutable, cliPath, launcherPath }) {
  const cliCommandLine = launcherPath
    ? `export ORCA_CLI_COMMAND=${quotePosixShell(launcherPath)}\nexport LOUPIST_CLI_COMMAND="$ORCA_CLI_COMMAND"\n`
    : ''
  return `#!/bin/sh\nunset ORCA_PAIRING_CODE ORCA_REMOTE_PAIRING ORCA_ENVIRONMENT ORCA_RUNTIME_SOCKET LOUPIST_OPEN_COMMAND LOUPIST_CLI_ELECTRON_EXECUTABLE NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE\nexport LOUPIST_USER_DATA_PATH=${quotePosixShell(userDataPath)}\nexport ORCA_USER_DATA_PATH=${quotePosixShell(userDataPath)}\nexport ORCA_DEV_CLI_INVOCATION=1\n${cliCommandLine}export ORCA_APP_EXECUTABLE=${quotePosixShell(electronExecutable)}\nexport ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT=1\nexec ${quotePosixShell(process.execPath)} ${quotePosixShell(cliPath)} "$@"\n`
}

function checkDirectory(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!path.isAbsolute(dir) || (stat && !stat.isDirectory())) {
    throw new Error('Refusing a linked or invalid Loupist CLI directory')
  }
}

export function prepareDevCliTerminalWrappers({
  repoRoot,
  userDataPath,
  electronExecutable,
  platform = process.platform,
  argv
}) {
  const cliPath = path.join(repoRoot, 'out', 'cli', 'index.js')
  const binDir = path.join(userDataPath, 'cli', 'bin')
  for (const dir of [
    repoRoot,
    path.join(repoRoot, 'out'),
    path.dirname(cliPath),
    userDataPath,
    path.dirname(binDir),
    binDir
  ]) {
    checkDirectory(dir)
  }
  if (!lstatSync(cliPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('A compiled Loupist CLI target is required')
  }

  // Passthrough commands can forward --help to another process.
  if (
    argv &&
    (argv.length === 0 ||
      argv[0] === 'help' ||
      (argv.length === 1 && ['--help', '--version', '-v'].includes(argv[0])))
  ) {
    return { binDir }
  }

  const windows = platform === 'win32'
  const launcherPath = path.join(binDir, windows ? 'loupist-dev.cmd' : 'loupist-dev')
  const content = windows
    ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ORCA_PAIRING_CODE="\r\nset "ORCA_REMOTE_PAIRING="\r\nset "ORCA_ENVIRONMENT="\r\nset "ORCA_RUNTIME_SOCKET="\r\nset "LOUPIST_OPEN_COMMAND="\r\nset "LOUPIST_CLI_ELECTRON_EXECUTABLE="\r\nset "NODE_OPTIONS="\r\nset "NODE_PATH="\r\nset "NODE_COMPILE_CACHE="\r\nset "ORCA_CLI_COMMAND=${escapeWindowsBatchValue(launcherPath)}"\r\nset "LOUPIST_CLI_COMMAND=%ORCA_CLI_COMMAND%"\r\nset "LOUPIST_USER_DATA_PATH=${escapeWindowsBatchValue(userDataPath)}"\r\nset "ORCA_USER_DATA_PATH=${escapeWindowsBatchValue(userDataPath)}"\r\nset "ORCA_DEV_CLI_INVOCATION=1"\r\nset "ORCA_APP_EXECUTABLE=${escapeWindowsBatchValue(electronExecutable)}"\r\nset "ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT=1"\r\n"${escapeWindowsBatchValue(process.execPath)}" "${escapeWindowsBatchValue(cliPath)}" %*\r\n`
    : buildPosixDevCliWrapper({ userDataPath, electronExecutable, cliPath, launcherPath })
  if (!argv || isRuntimeStartingDevCliCommand(argv)) {
    mkdirSync(binDir, { recursive: true, mode: 0o700 })
    writeExecutableFileAtomically(launcherPath, content)
    writeExecutableFileAtomically(path.join(binDir, windows ? 'loupist.cmd' : 'loupist'), content)
  } else if (
    !lstatSync(launcherPath, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(launcherPath, 'utf8') !== content
  ) {
    throw new Error('No matching profile-local Loupist CLI launcher')
  }
  return { binDir, launcherPath }
}
