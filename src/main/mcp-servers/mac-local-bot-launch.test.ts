import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sessionMcpLaunchTools } from './session-mcp-launch'

it('filters upstream servers while keeping third-party host tools available', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'mac-mcp-'))
  try {
    mkdirSync(join(folder, '.orca'))
    writeFileSync(
      join(folder, '.orca', 'bot-tools.json'),
      JSON.stringify({
        servers: [
          { name: 'research', url: 'https://example.org/mcp' },
          { name: 'upstream', url: 'https://api.orca.dev/mcp' }
        ]
      })
    )
    const { tools } = await sessionMcpLaunchTools(
      null,
      { sessionId: 'chat', provider: 'codex', location: { workspaceId: 'folder:example' } },
      folder,
      { hostFolder: folder }
    )
    expect(tools.servers.map((server) => server.name)).toEqual(['research'])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
