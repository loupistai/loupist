import type { Hash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, sep, delimiter, isAbsolute } from 'node:path'
import type { Definition } from '../../shared/rpc-contract/program-params'

type Invocation = { script?: string; module?: string }

// Only options with known arity can be skipped without mistaking an operand for the entry file.
const nodeSwitches = new Set([
  '--no-warnings',
  '--trace-warnings',
  '--enable-source-maps',
  '--no-deprecation',
  '--pending-deprecation',
  '--throw-deprecation',
  '--trace-deprecation',
  '--trace-uncaught',
  '--trace-exit',
  '--trace-sync-io',
  '--use-strict'
])

export function scriptInvocation({ command, args }: Definition): Invocation | undefined {
  const name = basename(command).replace(/\.exe$/i, '')
  const node = /^node$/i.test(name)
  if (!node && !/^python[\d.]*$/i.test(name)) {
    return undefined
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('-') || arg === '--') {
      const script = arg === '--' ? args[i + 1] : arg
      return { script: script === '-' ? undefined : script }
    }
    if (arg === '-') {
      return {}
    }
    if (node) {
      if (
        nodeSwitches.has(arg) ||
        /^--(?:max-old-space-size|max-semi-space-size|stack-trace-limit)=\d+$/.test(arg) ||
        /^--unhandled-rejections=(?:strict|throw|warn|warn-with-error-code|none)$/.test(arg)
      ) {
        continue
      }
      return {}
    }
    if (arg === '--check-hash-based-pycs') {
      if (!['default', 'always', 'never'].includes(args[++i])) {
        return {}
      }
      continue
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]
      if (flag === 'm') {
        return { module: arg.slice(j + 1) || args[i + 1] }
      }
      if (flag === 'W' || flag === 'X') {
        if (j === arg.length - 1) {
          i++
        }
        break
      }
      if (!'bBdEIOPqRsStuvx'.includes(flag)) {
        return {}
      }
    }
  }
  return {}
}

export function indirectFiles(cwd: string, root: string, p: Definition, spec?: string) {
  const name = basename(p.command)
    .toLowerCase()
    .replace(/\.(exe|cmd)$/, '')
  const files: string[] = []
  if (spec && /^\w+(?:\.\w+)*$/.test(spec)) {
    const path = spec.split('.').join(sep)
    files.push(`${path}.py`, join(path, '__main__.py'))
    for (let dir = path; dir !== '.'; dir = dirname(dir)) {
      files.push(join(dir, '__init__.py'))
    }
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    for (let dir = cwd; ; dir = dirname(dir)) {
      files.push(join(dir, 'package.json'))
      if (dir === root || dir === dirname(dir)) {
        break
      }
    }
  }
  return files
}

export async function hashPath(hash: Hash, p: Definition, path: string) {
  hash.update(JSON.stringify(path))
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    const names =
      process.platform === 'win32'
        ? [p.command, `${p.command}.exe`, `${p.command}.cmd`]
        : [p.command]
    for (const name of names) {
      const target = await realpath(join(dir, name)).catch(() => undefined)
      if (!target) {
        continue
      }
      const info = await stat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'EACCES') {
          return undefined
        }
        throw error
      })
      if (info?.isFile()) {
        hash.update(
          JSON.stringify([target, String(info.ino), String(info.size), String(info.ctimeNs)])
        )
      }
    }
  }
}
