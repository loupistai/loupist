import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  claudeOwnServerNames,
  readClaudeInheritedTools,
  cmdShimmedCommand
} from './bot-tools-claude'

describe('Claude config files saved with a UTF-8 BOM', () => {
  let root: string
  let configDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bot-tools-claude-'))
    configDir = join(root, 'config')
    mkdirSync(configDir)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('reads user servers and enabled plugins', async () => {
    writeFileSync(
      join(configDir, '.claude.json'),
      `\uFEFF${JSON.stringify({ mcpServers: { linear: { type: 'http', url: 'https://x' } } })}`
    )
    writeFileSync(
      join(configDir, 'settings.json'),
      `\uFEFF${JSON.stringify({ enabledPlugins: { 'review@market': true } })}`
    )

    expect(await readClaudeInheritedTools(configDir)).toEqual([
      { name: 'linear' },
      { name: 'review', plugin: true }
    ])
  })

  it("reads a folder's .mcp.json servers", async () => {
    writeFileSync(
      join(root, '.mcp.json'),
      `\uFEFF${JSON.stringify({ mcpServers: { docs: { command: 'docs-mcp' } } })}`
    )

    expect(await claudeOwnServerNames(configDir, root)).toEqual(['docs'])
  })
})

it('wraps only known Windows package shims and protects the command boundary', () => {
  const wrap = (command: string, args: string[] = []) =>
    cmdShimmedCommand({ command, args }, 'win32')
  expect(wrap('npx.cmd', ['a&b'])).toEqual({
    command: 'cmd',
    args: ['/d', '/v:off', '/c', 'npx.cmd', 'a^^^&b']
  })
  const path = 'C:\\Program Files\\nodejs\\NPX.CMD'
  expect(wrap(path, ['two words'])).toEqual({
    command: 'cmd',
    args: ['/d', '/v:off', '/c', '@', path, 'two words']
  })
  expect(wrap('pnpm.bat').command).toBe('cmd')
  expect(wrap('custom.cmd').command).toBe('custom.cmd')
  expect(wrap('npx.exe').command).toBe('npx.exe')
  expect(cmdShimmedCommand({ command: path, args: [] }, 'linux').command).toBe(path)
  const unsafe = wrap('C:\\a&whoami\\npx.cmd')
  expect(unsafe.args.at(-1)).toMatch(/exit \/b 1$/)
  expect(unsafe.args.join(' ')).not.toContain('whoami')
  expect(wrap('C:\\x;y\\npx.cmd')).toEqual(unsafe)
  expect(wrap('npx.cmd', ['x" & whoami'])).toEqual(unsafe)
  expect(wrap('npx', ['%PATH%'])).toEqual(unsafe)
  expect(wrap('yarn', ['!name!'])).toEqual(unsafe)
})
