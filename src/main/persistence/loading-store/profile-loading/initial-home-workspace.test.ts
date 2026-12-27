import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { installFakeAppEnvironment } from '../../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'

type SwapHooks = {
  beforeCreating?: (path: string) => void
  afterCreating?: (path: string) => void
}
const swap = vi.hoisted((): SwapHooks => ({}))

vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof FsPromises>()
  return {
    ...actual,
    mkdir: async (path: string, options?: { mode?: number }) => {
      swap.beforeCreating?.(path)
      await actual.mkdir(path, options)
      swap.afterCreating?.(path)
    }
  }
})

import { createInitialHomeProject, discardInitialHomeProject } from './initial-home-workspace'

const home = mkdtempSync(join(tmpdir(), 'loupist-home-anchor-'))

afterEach(() => {
  swap.beforeCreating = undefined
  swap.afterCreating = undefined
  rmSync(home, { recursive: true, force: true })
})

it('never adopts existing research when the parent is restored before the first inspection', async () => {
  mkdirSync(home, { recursive: true })
  installFakeAppEnvironment({ getPath: () => home })
  const projects = join(home, 'loupist', 'workspaces')
  const leaf = join(projects, 'my-research')
  mkdirSync(leaf, { recursive: true })
  writeFileSync(join(leaf, 'private.txt'), 'existing')
  swap.afterCreating = (path) => {
    if (path === leaf) {
      unlinkSync(projects)
      renameSync(`${projects}.real`, projects)
    }
  }
  swap.beforeCreating = (path) => {
    if (path === leaf) {
      renameSync(projects, `${projects}.real`)
      mkdirSync(join(home, 'decoy'))
      symlinkSync(join(home, 'decoy'), projects, 'junction')
    }
  }

  expect((await createInitialHomeProject())?.path).toBe(join(home, 'Loupist Home'))
  expect(readdirSync(join(home, 'decoy', 'my-research'))).toEqual([])
  expect(readFileSync(join(leaf, 'private.txt'), 'utf-8')).toBe('existing')
})

it('recovers only an untouched private reservation and keeps files added before a retry', async () => {
  mkdirSync(home, { recursive: true })
  installFakeAppEnvironment({ getPath: () => home })
  const saved = join(home, 'reservation.json')
  const projects = join(home, 'loupist', 'workspaces')
  const path = join(projects, 'my-research')
  const first = await createInitialHomeProject(saved)
  if (!first) {
    throw new Error('Expected a fresh research workspace')
  }
  expect(first).toMatchObject({ path, kind: 'folder', displayName: 'My Research' })
  if (process.platform !== 'win32') {
    expect(statSync(path).mode & 0o077).toBe(0)
  }
  expect((await createInitialHomeProject(saved))?.path).toBe(path)

  writeFileSync(join(path, 'private.txt'), 'existing')
  expect((await createInitialHomeProject(saved))?.path).toBe(join(projects, 'my-research 2'))
  await discardInitialHomeProject(first)
  expect(readFileSync(join(path, 'private.txt'), 'utf-8')).toBe('existing')
})
