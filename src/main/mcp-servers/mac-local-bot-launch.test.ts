import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { sessionMcpLaunchTools } from './session-mcp-launch'

const mode = vi.hoisted(() => ({ qa: true }))

vi.mock(import('../startup/mac-local-build'), async (importOriginal) => ({
  ...(await importOriginal()),
  isolatedDesktop: true,
  macLocalBuild: true,
  get macLocalQa() {
    return mode.qa
  }
}))

it.each([false, true])(
  'filters host network tools before passing them to an agent (QA=%s)',
  async (qa) => {
    mode.qa = qa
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
      mode.qa = true
      rmSync(folder, { recursive: true, force: true })
    }
  }
)
