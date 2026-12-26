import { z } from 'zod'
import { indirectFiles, hashPath, scriptInvocation, runnerConfigs } from './program-inputs'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseShellArgs } from '../../shared/shell-args'
import {
  hasNativeExecutableMagic,
  NATIVE_EXECUTABLE_HEAD_BYTES,
  readFileHead
} from '../../shared/shell/launch/cli-runtime-pairing-inputs'
import { environment } from './program-environment'
import { requireThat } from './contract'
import type { Definition } from '../../shared/rpc-contract/program-params'
function within(root: string, path: string) {
  const part = relative(root, path)
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
}

const shell = /^(?:(?:ba|da|z|k|fi)?sh|cmd|powershell|pwsh)(?:\.exe)?$/i

function shellCommandIndex(words: string[], index: number) {
  const flag = words[index]
  if (/^(?:\/[ck]|-command)$/i.test(flag)) {
    return index + 1
  }
  if (!/^-\w*c$/i.test(flag)) {
    return -1
  }
  let operand = index + 1
  while (operand < words.length && /^(?:[-+][a-zA-Z]+|--[\w-]+)$/.test(words[operand])) {
    operand += /^[-+]\w*[oO]$/.test(words[operand]) ? 2 : 1
  }
  return words[operand] === '--' ? operand + 1 : operand
}

function programArguments(p: Definition) {
  // The shell can itself be an argument, e.g. env sh -c 'node collector.js'.
  const words = [...p.args]
  const interpreter = [p.command, ...words].findIndex((word) => shell.test(basename(word)))
  if (interpreter !== -1) {
    for (let i = interpreter; i < words.length - 1; i++) {
      const operand = shellCommandIndex(words, i)
      if (operand >= 0 && operand < words.length) {
        words.push(...parseShellArgs(words[operand], { splitOperators: true }))
        requireThat(words.length <= 128, 'too_many_arguments')
      }
    }
  }
  return new Set(words)
}

async function scriptPath(cwd: string, arg: string, path: string) {
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL'].includes(error.code ?? '')) {
      return null
    }
    throw error
  })
  // POSIX follows symlinks before '..', while some interpreters normalize first.
  if (process.platform !== 'win32' && arg.includes('/../')) {
    const literal = isAbsolute(arg) ? arg : `${cwd}${sep}${arg}`
    const actual = await realpath(literal).catch(() => null)
    requireThat(actual === target, 'invalid_script')
  }
  return target
}

export async function programTarget(workspace: string, p: Definition, approve: boolean) {
  const root = await realpath(workspace)
  const cwd = await realpath(resolve(workspace, p.cwd))
  requireThat(within(root, cwd) && (await stat(cwd)).isDirectory(), 'invalid_directory')
  const hash = createHash('sha256').update(JSON.stringify([cwd, p.command, p.args]))
  if (p.connection) {
    hash.update(JSON.stringify(p.connection))
  }
  const files = new Set<string>()
  let file: string | undefined
  const commandPath =
    p.command.includes('/') || (process.platform === 'win32' && /[\\:]/.test(p.command))
  const invocation = scriptInvocation(p)
  const indirect = indirectFiles(cwd, root, p, invocation?.module)
  let localExecutable = false
  let script: string | undefined
  const entryDirectory = invocation?.script && dirname(resolve(cwd, invocation.script))
  const configs =
    entryDirectory && within(root, entryDirectory)
      ? [...runnerConfigs(cwd, root, p.command), ...runnerConfigs(entryDirectory, root, p.command)]
      : []
  const inputs = invocation?.inputs ?? []
  const args = [...programArguments(p)].filter(
    (arg) =>
      !arg.startsWith('--') ||
      !arg.includes('=') ||
      !inputs.includes(arg.slice(arg.indexOf('=') + 1))
  )
  const candidates = [...new Set([...args, ...indirect, ...configs, ...inputs])]
  const selected = commandPath
    ? resolve(cwd, p.command)
    : await hashPath(hash, p, environment().PATH, files)
  let eligible = !!selected
  const eligibleRunner = async (path: string) => {
    const head = await readFileHead(path, 128)
    if (hasNativeExecutableMagic(head)) {
      return true
    }
    if (
      /^tsx$/i.test(basename(p.command)) &&
      /^#!\/usr\/bin\/env node\r?\n/.test(head.toString())
    ) {
      const node = await hashPath(hash, { ...p, command: 'node' }, environment().PATH, files)
      if (node) {
        files.add(node)
        return hasNativeExecutableMagic(await readFileHead(node, NATIVE_EXECUTABLE_HEAD_BYTES))
      }
    }
    return false
  }
  if (selected && !commandPath) {
    files.add(selected)
    eligible = await eligibleRunner(selected)
  }
  const data = new Set(p.readOnlyData)
  if (data.size) {
    requireThat(invocation?.index !== undefined, 'invalid_script')
    for (const arg of data) {
      requireThat(
        /^[^-].*\.csv$/i.test(arg) &&
          p.args.indexOf(arg) > invocation.index &&
          !inputs.includes(arg),
        'invalid_script'
      )
    }
    hash.update(JSON.stringify(['data', ...data]))
  }
  if (commandPath) {
    candidates.unshift(p.command)
  }
  let sensitive = p.args.some((arg) => /^--env-file(?:=|$)/.test(arg))
  let remaining = 64 * 1024 * 1024
  for (const [index, raw] of candidates.entries()) {
    const command = commandPath && index === 0
    const arg =
      !command && raw !== invocation?.script && raw.startsWith('-') && raw.includes('=')
        ? raw.slice(raw.indexOf('=') + 1)
        : raw
    if (!arg) {
      continue
    }
    const path = resolve(cwd, arg)
    const local = within(root, path)
    if (process.platform === 'win32' && !local) {
      requireThat(!path.startsWith('\\\\'), 'invalid_script')
    }
    const target = await scriptPath(cwd, arg, path)
    if (process.platform === 'win32' && target && !within(root, target)) {
      requireThat(!target.startsWith('\\\\'), 'invalid_script')
    }
    const info = target && (await stat(target, { bigint: true }))
    if (
      data.has(raw) ||
      (data.has(arg) &&
        raw.startsWith('--allow-read=') &&
        /^deno(?:\.exe)?$/i.test(basename(p.command)))
    ) {
      requireThat(
        !command &&
          target === path &&
          path !== selected &&
          path !== script &&
          info &&
          info.isFile() &&
          info.nlink === 1n &&
          !configs.includes(path) &&
          !inputs.some((input) => resolve(cwd, input) === path),
        'invalid_script'
      )
      hash.update(JSON.stringify(['csv', path]))
      continue
    }
    if (!target || !info || !info.isFile()) {
      if (configs.includes(raw) || inputs.includes(arg)) {
        files.add(path)
      }
      if (inputs.includes(arg)) {
        eligible = false
      }
      requireThat(!command, 'invalid_script')
      continue
    }
    files.add(target)
    if (!local || !within(root, target)) {
      // A virtualenv can link to a host interpreter. Never follow a script out of the workspace.
      requireThat(command && (local || isAbsolute(arg)), 'invalid_script')
      const head = await readFileHead(target, NATIVE_EXECUTABLE_HEAD_BYTES)
      requireThat(
        hasNativeExecutableMagic(head) &&
          (process.platform === 'win32' ? /\.(?:exe|com)$/i.test(arg) : head[0] !== 0x4d),
        'invalid_script'
      )
      files.add(path)
      hash.update(JSON.stringify([target, [info.dev, info.ino, info.size, info.ctimeNs].join('-')]))
      continue
    }
    if (command) {
      eligible = await eligibleRunner(target)
    }
    localExecutable ||= command
    files.add(path)
    if (!command && raw === invocation?.script) {
      script = target
    }
    if (!configs.includes(raw) && !inputs.includes(arg)) {
      file ??= target
    }
    if (!approve && !configs.includes(raw) && !inputs.includes(arg)) {
      continue
    }
    const handle = await open(
      target,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
    )
    try {
      const info = await handle.stat()
      remaining -= info.size
      requireThat(info.isFile() && remaining >= 0, 'invalid_script')
      hash.update(JSON.stringify([arg, target, info.size]))
      if (inputs.includes(arg) || configs.includes(raw)) {
        sensitive ||= /^\.env(?:\.|$)/.test(basename(target))
        const bytes = await handle.readFile()
        hash.update(bytes)
        if (
          /(?:NODE_OPTIONS|BUN_OPTIONS|PYTHONPATH|PYTHONHOME|LD_PRELOAD|DYLD_INSERT_LIBRARIES|DENO_FLAGS)\s*=|^\s*preload\s*=/im.test(
            bytes.toString()
          )
        ) {
          eligible = false
        }
        if (
          basename(p.command)
            .replace(/\.exe$/i, '')
            .toLowerCase() === 'bun' &&
          basename(raw) === 'package.json' &&
          invocation?.script
        ) {
          try {
            const metadata = z
              .object({ scripts: z.record(z.string(), z.unknown()).optional() })
              .parse(JSON.parse(bytes.toString()))
            if (Object.hasOwn(metadata.scripts ?? {}, invocation.script)) {
              eligible = false
            }
          } catch {
            eligible = false
          }
        }
        continue
      }
      for await (const chunk of handle.createReadStream({ autoClose: false, end: info.size })) {
        hash.update(chunk)
      }
    } finally {
      await handle.close()
    }
  }
  const executable = basename(p.command)
  file = script ?? file
  const canAutoStart = !!(
    eligible &&
    file &&
    !indirect.length &&
    !shell.test(executable) &&
    (invocation ? script : localExecutable)
  )
  return {
    cwd,
    selected,
    sensitive,
    file,
    files,
    mutable: !commandPath || !canAutoStart,
    canAutoStart,
    missingScript: !!invocation?.script && !script,
    digest: hash.digest('hex')
  }
}
