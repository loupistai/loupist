import { expect, it } from 'vitest'
import { asRuntime, asStub } from '../bots/bot-finished-chat-close.test-fixture'
import { withPlatform } from '../persistence/persistence-test-harness'
import { chartScope } from './investment-storage'
import { resolveWatchOwner } from './watchlist-owner'

it('keeps Windows bot links across path spellings but rejects a replacement folder', async () => {
  await withPlatform('win32', async () => {
    const workspace = 'folder:demo'
    const project = { id: 'research', createdAt: 1 }
    let folder = { id: 'demo', projectId: project.id, createdAt: 2, folderPath: 'C:\\Dev\\Demo' }
    let path = folder.folderPath
    const store = asStub<Parameters<typeof resolveWatchOwner>[1]>({
      getFolderWorkspace: () => folder,
      getProjectGroups: () => [],
      getProjects: () => [project]
    })
    const runtime = asRuntime({
      resolveTerminalWorkspaceLaunchScope: async () => ({
        id: workspace,
        folderWorkspace: folder,
        path
      })
    })
    const initial = await resolveWatchOwner(runtime, store, 'id:folder:demo')
    const read = (fingerprint: string) =>
      resolveWatchOwner(runtime, store, 'id:@source', {
        source: { workspace, fingerprint, selectedAt: 3 },
        current: () => true
      })
    // Saved by v0.3.9 with the original mixed-case backslash path.
    const legacy = '1f5966d6c3c1847dafe151e7ce0ca332fa018be8436528e4fafd0932c19c87c4'
    for (const alias of ['C:/Dev/Demo', 'c:\\dev\\demo']) {
      path = alias
      const linked = await read(initial.fingerprint)
      expect(linked.current()).toBe(true)
      expect((await read(legacy)).current()).toBe(true)
      expect(chartScope('project', workspace, undefined, linked.directory)).toBe(
        '644a544cafa961982ec90654d3fe55057c6fd85eeb4877c2efdb229233b20da9'
      )
    }
    folder = { ...folder, folderPath: path }
    expect(initial.current()).toBe(true)
    expect((await read(initial.fingerprint)).current()).toBe(true)
    path = 'C:\\Dev\\Other'
    folder = { ...folder, folderPath: path }
    expect(initial.current()).toBe(false)
    await expect(read(initial.fingerprint)).rejects.toThrow('linked project changed')
    await expect(read(legacy)).rejects.toThrow('linked project changed')
  })
})
