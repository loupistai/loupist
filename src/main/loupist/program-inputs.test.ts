import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { programTarget } from './program-process'

it('pins the Python entry point only after consuming interpreter options', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'program-options-'))
  const file = 'sync_futures_demo.py'
  const command = process.platform === 'win32' ? 'python.exe' : 'python3'
  await writeFile(join(cwd, command), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 })
  const inspect = (args: string[]) =>
    programTarget(
      cwd,
      { cwd: '.', kind: 'daemon', name: 'feed', command: join(cwd, command), args },
      true
    )
  try {
    await writeFile(join(cwd, file), 'print(1)')
    const original = await inspect(['-B', '-u', file, '--watch'])
    expect(original.canAutoStart).toBe(true)
    expect(
      (await inspect(['-Bu', '-X', 'dev', '-Wignore', '--', file, '-m', 'foo'])).canAutoStart
    ).toBe(true)
    for (const args of [['-B', '-m', 'feed'], ['-uc', 'pass'], ['-X'], ['-'], ['-unknown']]) {
      expect((await inspect([...args, file])).canAutoStart).toBe(false)
    }
    await writeFile(join(cwd, file), 'print(2)')
    expect((await inspect(['-B', '-u', file, '--watch'])).digest).not.toBe(original.digest)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('pins the native interpreter behind a virtualenv link without admitting external scripts', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'program-venv-')))
  const cwd = join(root, 'workspace')
  const command =
    process.platform === 'win32'
      ? join('.venv', 'Scripts', 'python.exe')
      : join('.venv', 'bin', 'python')
  const interpreter = join(cwd, command)
  const inspect = () =>
    programTarget(
      cwd,
      { cwd: '.', kind: 'daemon', name: 'feed', command, args: ['-B', '-u', 'feed.py'] },
      true
    )
  try {
    await mkdir(join(cwd, '.venv'), { recursive: true })
    await mkdir(join(root, 'first'))
    await mkdir(join(root, 'second'))
    const windows = process.platform === 'win32'
    const link = windows ? join(cwd, '.venv', 'Scripts') : interpreter
    if (!windows) {
      await mkdir(join(cwd, '.venv', 'bin'))
    }
    const target = (dir: string) => join(root, dir, windows ? 'python.exe' : 'python')
    const pointAt = (dir: string) =>
      windows ? symlink(join(root, dir), link, 'junction') : symlink(target(dir), link)
    const magic = windows ? [0x4d, 0x5a] : [0x7f, 0x45, 0x4c, 0x46]
    for (const dir of ['first', 'second']) {
      await writeFile(target(dir), Buffer.from(magic))
    }
    await pointAt('first')
    await writeFile(join(cwd, 'feed.py'), 'print(1)')
    const first = await inspect()
    expect(first.canAutoStart).toBe(true)
    expect(first.files.has(interpreter)).toBe(true)
    await unlink(link)
    await pointAt('second')
    expect((await inspect()).digest).not.toBe(first.digest)
    await writeFile(target('second'), '#!/bin/sh')
    await expect(inspect()).rejects.toThrow('invalid_script')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('binds Node diagnostic flags to the script and excludes inline and preload execution', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'program-node-options-'))
  const script = 'feed.cjs'
  const inspect = (args: string[]) =>
    programTarget(
      cwd,
      { cwd: '.', kind: 'daemon', name: 'feed', command: 'node', args: [...args, script] },
      true
    )
  try {
    await writeFile(join(cwd, script), 'console.log(1)')
    expect((await inspect(['--no-warnings', '--enable-source-maps'])).canAutoStart).toBe(true)
    for (const args of [['-e', '0'], ['--eval=0'], ['-p', '0'], ['-r', 'dep'], ['--import=dep']]) {
      expect((await inspect(['--no-warnings', ...args])).canAutoStart).toBe(false)
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('pins runner inputs and the selected executable while allowing declared price updates', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'runner-options-')))
  const prior = process.env.PATH
  const path = await import('node:path')
  const commands = [
    ['bun', 'run', 'feed.ts'],
    ['deno', 'run', '--allow-read', 'feed.ts'],
    ['tsx', 'feed.ts'],
    ['uv', 'run', 'feed.py'],
    ['node', '--env-file=.env', 'feed.js']
  ]
  try {
    await mkdir(join(cwd, 'other'))
    for (const [name] of commands) {
      const file = name + (process.platform === 'win32' ? '.exe' : '')
      await writeFile(join(cwd, file), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 })
    }
    for (const name of ['feed.ts', 'feed.py', 'feed.js', 'prices.csv', '.env']) {
      await writeFile(join(cwd, name), 'A=1')
    }
    process.env.PATH = [cwd, join(cwd, 'other'), prior].join(path.delimiter)
    const inspect = (command: string, args: string[]) =>
      programTarget(
        cwd,
        {
          cwd: '.',
          kind: 'daemon',
          name: 'feed',
          command,
          args: [...args, 'prices.csv'],
          readOnlyData: ['prices.csv']
        },
        true
      )
    for (const [command, ...args] of commands) {
      const original = await inspect(command, args)
      expect(original.canAutoStart).toBe(true)
      await writeFile(join(cwd, 'prices.csv'), command)
      await writeFile(join(cwd, 'other', command), 'unused', { mode: 0o755 })
      expect((await inspect(command, args)).digest).toBe(original.digest)
      const file = command === 'node' ? '.env' : args.at(-1)!
      await writeFile(join(cwd, file), `B=${command}`)
      expect((await inspect(command, args)).digest).not.toBe(original.digest)
    }
    await expect(inspect('node', ['--env-file=prices.csv', 'feed.js'])).rejects.toThrow()
    await expect(inspect('deno', ['run', '--unknown', 'feed.ts'])).rejects.toThrow()
  } finally {
    process.env.PATH = prior
    await rm(cwd, { recursive: true, force: true })
  }
})
