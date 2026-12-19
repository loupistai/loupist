import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createLoginEnrollment, loginMarker, readLoginEntry } from './program-login-entry'

it('keeps one login owner across interrupted registration and overlapping program and automation removals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loupist-login-'))
  let enabled = false
  const initial = {
    source: 'programs' as const,
    root,
    owner: 'profile-a',
    enabled: true,
    current: () => true,
    registered: () => enabled,
    configure: async (value: boolean) => {
      enabled = value
    }
  }
  try {
    const first = createLoginEnrollment()
    await expect(
      first({
        ...initial,
        configure: async () => {
          enabled = true
          throw new Error('reply lost')
        }
      })
    ).rejects.toThrow('reply lost')
    const next = createLoginEnrollment()
    await expect(next({ ...initial, owner: 'profile-b', enabled: false })).rejects.toThrow(
      'Another installation'
    )
    await Promise.all([
      next({ ...initial, source: 'automations' }),
      next({ ...initial, enabled: false })
    ])
    expect(enabled).toBe(true)
    expect(await readLoginEntry(loginMarker(root, 'programs'))).toBeUndefined()
    expect(await readLoginEntry(loginMarker(root, 'automations'))).toBe('profile-a')
    await createLoginEnrollment()({ ...initial, source: 'automations', enabled: false })
    expect(enabled).toBe(false)
    expect(await readLoginEntry(loginMarker(root, 'automations'))).toBeUndefined()
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})
