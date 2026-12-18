import { Terminal } from '@xterm/headless'
import { expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import { selectActiveTabForWorktree } from '@/store/slices/tabs/active-tab-selection'
import { extractTerminalFileLinks } from '../../../../../shared/terminal/links/terminal-links'
import { findTerminalHttpLinkAtBufferPosition } from '../../../../../shared/terminal/links/terminal-link-buffer-hit-testing'
import { TERMINAL_HTTP_URL_REGEX } from '../../../../../shared/terminal/links/terminal-http-url-extraction'
import { openTerminalObject } from '../../investment/open-chat-object'
import { parseInvestmentEntityId } from '../../investment/workspace-object-ref'
import { handleOscLink } from './terminal-osc-link-routing'
import { createTranscriptLinkReader } from './terminal-transcript-links'

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: async () => ({ ok: true, result: {} }),
  callRuntimeRpcResponse: async () => ({ ok: true, result: {} })
}))

function write(terminal: Terminal, text: string) {
  return new Promise<void>((resolve) => terminal.write(text, resolve))
}

it('reads an entire wrapped object URL from either row and invalidates both on a changed destination', async () => {
  const terminal = new Terminal({ cols: 20, rows: 4, allowProposedApi: true })
  const read = createTranscriptLinkReader(
    () => undefined,
    () => terminal.buffer.active
  )
  await write(terminal, '검색 [A](loupist:chart/A%2FB).')
  const first = read(1)[0]
  const last = read(2)[0]
  expect(first).toMatchObject({
    href: 'loupist:chart/A%2FB',
    range: { start: { x: 10, y: 1 }, end: { x: 20, y: 1 } }
  })
  expect(last).toMatchObject({ href: 'loupist:chart/A%2FB' })
  expect(first.isBufferValid()).toBe(true)
  await write(terminal, '\r\x1b[Kbad?workspace=other')
  expect(first.isBufferValid()).toBe(false)
  expect(last.isBufferValid()).toBe(false)
  expect(read(1)).toEqual([])
  await write(terminal, '\r\n[ES](loupist:chart/ES1!)')
  expect(read(3)[0]).toMatchObject({ href: 'loupist:chart/ES1!' })
  terminal.dispose()
})

it('does not open a nested HTTP target from a rejected object link, even across a wrap', async () => {
  const text = 'loupist:world?x=https://example.com/ https://example.com/'
  expect(TERMINAL_HTTP_URL_REGEX.exec(text)?.index).toBe(37)
  for (const cols of [80, 28, 16]) {
    const terminal = new Terminal({ cols, rows: 5, allowProposedApi: true })
    await write(terminal, text)
    const hit = (index: number) =>
      findTerminalHttpLinkAtBufferPosition(
        terminal.buffer.active,
        { x: (index % cols) + 1, y: Math.floor(index / cols) + 1 },
        cols
      )
    expect(hit(17)).toBeNull()
    expect(hit(33)).toBeNull()
    expect(hit(42)).toBe('https://example.com/')
    terminal.dispose()
  }
})

it('keeps OSC labels and rejected destinations out of plain links and file fallback', async () => {
  const terminal = new Terminal({ cols: 160, rows: 3, allowProposedApi: true })
  const read = createTranscriptLinkReader(
    () => undefined,
    () => terminal.buffer.active
  )
  const text =
    'loupist:chart/A?host=B loupist:lens/note/../x loupist:world#run loupist:programs/start'
  await write(terminal, `${text} \x1b]8;;loupist:world\x07loupist:chart/decoy\x1b]8;;\x07`)
  expect(read(1)).toEqual([])
  expect(extractTerminalFileLinks(`${text} src/test.ts`).map((link) => link.pathText)).toEqual([
    'src/test.ts'
  ])
  terminal.dispose()
})

it('resolves only unambiguous underlined Codex destinations from the current reply', async () => {
  const terminal = new Terminal({ cols: 80, rows: 3, allowProposedApi: true })
  const status = {
    agentType: 'codex' as const,
    state: 'done' as const,
    prompt: '',
    updatedAt: 0,
    stateStartedAt: 0,
    paneKey: 't:1',
    stateHistory: [],
    lastAssistantMessage: '[Page](loupist:lens/note/alpha)',
    lastCompletedAssistantMessage: ''
  }
  const read = createTranscriptLinkReader(
    () => status,
    () => terminal.buffer.active
  )
  await write(terminal, '\x1b[?1049h\x1b[4mPage\x1b[0m')
  const link = read(1)[0]
  expect(link).toMatchObject({ href: 'loupist:lens/note/alpha' })
  status.lastCompletedAssistantMessage = '[Page](loupist:lens/note/other)'
  expect(link.isBufferValid()).toBe(false)
  expect(read(1)).toEqual([])
  await write(terminal, '\r\n\x1b[4mloupist:world\x1b[0m')
  status.lastAssistantMessage = '[loupist:world](loupist:knowledge)'
  expect(read(2)).toMatchObject([{ href: 'loupist:knowledge' }])
  status.lastCompletedAssistantMessage = '[loupist:world](loupist:lens)'
  expect(read(2)).toEqual([])
  terminal.dispose()
})

it('binds OSC object routes to the live terminal, its actual host and its active group', async ({
  onTestFinished
}) => {
  onTestFinished(() => useAppStore.setState(useAppStore.getInitialState(), true))
  const worktreeId = 'folder:research'
  useAppStore.setState({
    activeOrcaProfileId: 'profile',
    fetchFolderWorkspaces: async () => {},
    folderWorkspaces: [makeFolderWorkspace({ id: 'research', executionHostId: 'local' })]
  })
  useAppStore.getState().setActiveFolderWorkspace('research')
  const { id: sourceTabId } = useAppStore.getState().createTab(worktreeId)
  const source = { worktreeId, sourceTabId, runtimeEnvironmentId: null }
  const url = 'loupist:world/graph'
  expect(openTerminalObject(url, { ...source, runtimeEnvironmentId: 'other' })).toBe(false)
  expect(openTerminalObject(url, { ...source, sshConnectionId: 'other' })).toBe(false)
  const deps = {
    ...source,
    worktreePath: '/work/platform',
    sourceOwner: { kind: 'local' as const }
  }
  const click = { ctrlKey: true, metaKey: true, button: 0 }
  expect(handleOscLink(`${url}?workspace=other`, click, deps)).toBe(false)
  expect(handleOscLink(url, click, { ...deps, sourceOwner: { kind: 'unknown' } })).toBe(false)
  expect(handleOscLink(url, click, { ...deps, runtimeEnvironmentId: 'other' })).toBe(false)
  expect(handleOscLink(url, click, deps)).toBe(true)
  await vi.dynamicImportSettled()
  const active = selectActiveTabForWorktree(useAppStore.getState(), worktreeId)
  expect(parseInvestmentEntityId(active?.entityId ?? '')?.ref).toEqual({
    kind: 'world',
    objectId: 'world',
    viewId: 'graph'
  })
  expect(openTerminalObject('loupist:chart/wrong-group', source)).toBe(false)
})
