import { describe, expect, it, vi } from 'vitest'
import { normalizeCommandPositionals, parseArgs } from '../arguments/args'
import { AUTOMATION_COMMAND_SPECS } from '../specs/automations'
import { RuntimeClient } from '../runtime/client'
import { getExplicitTarget } from './automation-target-flags'

const parseFlags = (argv: string[]) => {
  const paths = AUTOMATION_COMMAND_SPECS.map((spec) => spec.path)
  const parsed = parseArgs(argv, paths, AUTOMATION_COMMAND_SPECS)
  return normalizeCommandPositionals(AUTOMATION_COMMAND_SPECS, parsed).flags
}

describe('automations target flags: an explicit empty selector must fail', () => {
  // An unset variable (`--workspace "$W"`) arrives as an empty string, not a valueless flag.
  const client = new RuntimeClient('/unused', undefined, null, null, 'orca')

  it('rejects an empty --workspace instead of falling back to the caller workspace', async () => {
    const flags = parseFlags(['automations', 'create', '--workspace', ''])
    await expect(getExplicitTarget(flags, '/unused', client)).rejects.toThrow(
      'Missing value for --workspace'
    )
  })

  it('rejects an empty --repo instead of dropping the target', async () => {
    const flags = parseFlags(['automations', 'create', '--repo', ''])
    await expect(getExplicitTarget(flags, '/unused', client)).rejects.toThrow(
      'Missing value for --repo'
    )
  })
})

it('resolves a bare automation workspace name to the matching folder key', async () => {
  const client = new RuntimeClient('/unused', undefined, null, null, 'orca')
  vi.spyOn(client, 'call').mockResolvedValue({
    id: 'req',
    ok: true,
    _meta: { runtimeId: 'host' },
    result: { worktree: { id: 'folder:orchard' } }
  })
  expect(
    await getExplicitTarget(
      parseFlags(['automations', 'create', '--workspace', 'Orchard']),
      '/unused',
      client
    )
  ).toEqual({ workspace: 'folder:orchard' })
})
