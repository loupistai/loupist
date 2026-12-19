import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { programTarget } from './program-process'

it('pins the Python entry point only after consuming interpreter options', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'program-options-'))
  const file = 'sync_futures_demo.py'
  const inspect = (args: string[]) =>
    programTarget(cwd, { cwd: '.', kind: 'daemon', name: 'feed', command: 'python3', args }, true)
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
