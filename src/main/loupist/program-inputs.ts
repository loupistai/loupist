import type { Hash } from 'node:crypto'
import { access, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, sep, delimiter, isAbsolute } from 'node:path'
import type { Definition } from '../../shared/rpc-contract/program-params'

type Invocation = { script?: string; module?: string; inputs?: string[]; index?: number }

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
  const runner = name.toLowerCase()
  const python = /^python[\d.]*$/i.test(name)
  if (!python && !['node', 'bun', 'deno', 'tsx', 'uv'].includes(runner)) {
    return undefined
  }
  const subcommand = runner === 'uv' || runner === 'deno'
  if (subcommand && args[0] !== 'run') {
    return {}
  }
  const inputs: string[] = []
  const start = subcommand || (runner === 'bun' && args[0] === 'run') ? 1 : 0
  for (let i = start; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('-') || arg === '--') {
      const index = arg === '--' ? i + 1 : i
      const script = args[index]
      if (!script || script.startsWith('-')) {
        return {}
      }
      if (runner === 'uv' && !/\.py$/i.test(script)) {
        return {}
      }
      if (['tsx', 'bun', 'deno'].includes(runner) && !/\.[cm]?[jt]sx?$/i.test(script)) {
        return {}
      }
      return { script, index, inputs }
    }
    if (arg === '-') {
      return {}
    }
    if (!python) {
      if (
        runner === 'node' &&
        (nodeSwitches.has(arg) ||
          /^--(?:max-old-space-size|max-semi-space-size|stack-trace-limit)=\d+$/.test(arg) ||
          /^--unhandled-rejections=(?:strict|throw|warn|warn-with-error-code|none)$/.test(arg))
      ) {
        continue
      }
      if (
        runner === 'deno' &&
        /^(?:--allow-(?:read|net|env|write)(?:=.+)?|--no-config|--no-prompt|--cached-only|--quiet)$/.test(
          arg
        )
      ) {
        continue
      }
      if (
        runner === 'uv' &&
        ['--offline', '--no-project', '--no-sync', '--frozen', '--locked'].includes(arg)
      ) {
        continue
      }
      if (runner === 'tsx' && arg === '--no-cache') {
        continue
      }
      if (runner === 'bun' && arg === '--no-install') {
        continue
      }
      const option = arg.split('=', 1)[0]
      if (
        option === '--env-file' ||
        (runner === 'tsx' && option === '--tsconfig') ||
        (runner === 'deno' && option === '--config')
      ) {
        if (
          !arg.includes('=') &&
          ((runner === 'deno' && option === '--env-file') || runner === 'node')
        ) {
          return {}
        }
        const input = arg.includes('=') ? arg.slice(option.length + 1) : args[++i]
        if (!input || input.startsWith('-')) {
          return {}
        }
        inputs.push(input)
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
  if (['npm', 'pnpm', 'yarn'].includes(name)) {
    for (let dir = cwd; ; dir = dirname(dir)) {
      files.push(join(dir, 'package.json'))
      if (dir === root || dir === dirname(dir)) {
        break
      }
    }
  }
  return files
}

export async function hashPath(hash: Hash, p: Definition, path: string, files: Set<string>) {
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
      if (
        info?.isFile() &&
        (await access(target, process.platform === 'win32' ? 0 : 1).then(
          () => true,
          () => false
        ))
      ) {
        hash.update(
          JSON.stringify([
            join(dir, name),
            target,
            String(info.ino),
            String(info.size),
            String(info.ctimeNs)
          ])
        )
        files.add(target)
        return join(dir, name)
      }
    }
  }
  return undefined
}

export function runnerConfigs(cwd: string, root: string, command: string) {
  const runner = basename(command)
    .replace(/\.exe$/i, '')
    .toLowerCase()
  const names: Record<string, string[]> = {
    node: ['package.json'],
    tsx: ['package.json', 'tsconfig.json'],
    bun: [
      'package.json',
      'bunfig.toml',
      'tsconfig.json',
      '.env',
      '.env.local',
      '.env.development',
      '.env.production',
      '.env.test'
    ],
    deno: ['deno.json', 'deno.jsonc', 'deno.lock', 'package.json'],
    uv: ['pyproject.toml', 'uv.toml', 'uv.lock', '.python-version']
  }
  const files: string[] = []
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const name of names[runner] ?? []) {
      files.push(join(dir, name))
    }
    if (dir === root || dir === dirname(dir)) {
      break
    }
  }
  return files
}
