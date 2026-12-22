// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { WorldPage } from '../../../../../shared/loupist/world-query'
import { appendWorldPage, readWorldWindow } from './world-explorer-pages'
import { INITIAL_WORLD_EXPLORER_STATE } from './world-explorer-state'
import { useWorldExplorerQueries } from './use-world-explorer-queries'

function page(generation: number, start = 1, count = 1): WorldPage {
  const hits = Array.from({ length: count }, (_, i) => {
    const revisionId = String(start + i).padStart(64, '0')
    return {
      revisionId,
      citation: { revisionId, byteStart: 0, byteEnd: 1, selectedDigest: revisionId },
      fromId: 'a'.repeat(64),
      toId: null,
      from: 'A',
      relation: 'reports',
      to: 'B',
      title: 'Report',
      excerpt: '1',
      recordedAt: '2026-12-10T09:00:00Z',
      authorityRank: 10 as const,
      originTaintJson: ['clean' as const],
      contested: false,
      historical: false,
      score: 1,
      observation: null
    }
  })
  return {
    generation,
    hits,
    cursor: start === 1 ? count : null,
    entityCount: 1,
    restrictedRefs: [],
    truncated: false,
    collapsed: false,
    nodes: [
      {
        kind: 'entity',
        id: hits[0].fromId,
        label: 'A',
        communityId: 'A',
        degree: 1,
        evidenceCount: 151,
        contestedCount: 0,
        authorityRanks: [10],
        originTaintJson: ['clean'],
        citations: [hits[0].citation]
      }
    ],
    edges: [],
    sharedNeighbors: [],
    sharedRelations: [],
    alignedMetrics: []
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function open() {
  const requests: ReturnType<typeof Promise.withResolvers<WorldPage>>[] = []
  let notifyChange: (revoked?: boolean) => void = () => {
    throw new Error('No subscription')
  }
  vi.stubGlobal('api', {
    loupist: {
      worldQuery: () => {
        const request = Promise.withResolvers<WorldPage>()
        requests.push(request)
        return request.promise
      },
      subscribe: (notify: (event: object) => void) => {
        notifyChange = (revoked = false) => notify({ workspace: 'A', domain: 'knowledge', revoked })
        return () => {}
      }
    }
  })
  const hook = renderHook(
    (workspace: string) =>
      useWorldExplorerQueries({
        workspace,
        host: 'local',
        state: INITIAL_WORLD_EXPLORER_STATE,
        t: (_, fallback) => fallback
      }),
    { initialProps: 'A' }
  )
  await act(async () => requests[0].resolve(page(4, 1, 150)))
  return { ...hook, requests, notifyChange, revoke: () => notifyChange(true) }
}

it('retains a visible generation during overlapping notices and rejects a late replacement', async () => {
  const { result, notifyChange, requests } = await open()
  const previous = result.current.displayPage
  act(() => notifyChange())
  act(() => notifyChange())
  expect(result.current.displayPage).toBe(previous)
  await act(async () => requests[2].resolve(page(6)))
  await act(async () => requests[1].resolve(page(5)))
  expect(result.current.displayPage?.generation).toBe(6)
  act(() => notifyChange())
  await act(async () => requests[3].reject(new Error('denied')))
  expect(result.current.displayPage).toBeNull()
})

it('removes the cut on revocation, including while reauthorization is pending or denied', async () => {
  const { result, revoke, requests } = await open()
  expect(result.current.rawPage?.generation).toBe(4)
  act(revoke)
  expect(result.current.displayPage).toBeNull()
  await act(async () => requests[1].reject(new Error('denied')))
  expect(result.current.rawPage).toBeNull()
  expect(result.current.failure).toBe('unavailable')
})

it('rejects late cursors across scope changes, refreshes and generation mismatches', async () => {
  const { result, rerender, requests } = await open()
  act(result.current.handleLoadMore)
  rerender('B')
  await act(async () => requests[2].resolve(page(4)))
  await act(async () => requests[1].resolve(page(4, 151)))
  expect(result.current.rawPage?.hits).toHaveLength(1)
  act(result.current.handleLoadMore)
  act(result.current.refresh)
  await act(async () => requests[4].resolve(page(5)))
  await act(async () => requests[3].resolve(page(4, 2)))
  expect(result.current.rawPage).toEqual(page(5))
  act(result.current.handleLoadMore)
  await act(async () => requests[5].resolve(page(4, 2)))
  expect(result.current.rawPage).toEqual(page(5))
})

it('retains the first record after a full 150-hit window', async () => {
  const { result, requests } = await open()
  act(result.current.handleLoadMore)
  await act(async () => requests[1].resolve(page(4, 151)))
  expect(result.current.displayPage?.hits[150].revisionId).toBe('151'.padStart(64, '0'))
})

it('refreshes assembled pages atomically without mixing generations', async () => {
  const { result, requests, notifyChange } = await open()
  act(result.current.handleLoadMore)
  await act(async () => requests[1].resolve(page(4, 151)))
  act(() => notifyChange())
  await act(async () => requests[2].resolve(page(5, 1, 150)))
  expect(result.current.rawPage?.generation).toBe(4)
  await act(async () => requests[3].resolve(page(5, 151)))
  expect(result.current.rawPage?.generation).toBe(5)
  expect(result.current.rawPage?.hits).toHaveLength(151)
})

it('reloads a bounded later window at a fresh generation and falls back if it vanished', async () => {
  const first = page(4)
  const seed = first.nodes[0]
  first.nodes = Array.from({ length: 2000 }, (_, i) => ({ ...seed, id: String(i) }))
  const last = appendWorldPage({ page: first, start: 0, depth: 1 }, page(4, 2001), 2000)
  const read = async ({ cursor = 0 }) => page(5, cursor + 1)
  const fresh = await readWorldWindow(read, () => true, last)
  expect(fresh.page).toEqual(page(5, 2001))
  const shrunk = await readWorldWindow(
    async ({ cursor }) => (cursor ? { ...page(6), nodes: [] } : page(6)),
    () => true,
    fresh
  )
  expect(shrunk.page).toEqual(page(6))
})

it('clears a denied cursor without leaving earlier evidence on display', async () => {
  const { result, requests } = await open()
  act(result.current.handleLoadMore)
  await act(async () => requests[1].reject(new Error('denied')))
  expect(result.current.displayPage).toBeNull()
  expect(result.current.errorMessage).toBeTruthy()
})

it('keeps authorized results on a temporary cursor failure and clears them after a withdrawal', async () => {
  const { result, requests } = await open()
  act(result.current.handleLoadMore)
  await act(async () => requests[1].reject(new Error('timeout')))
  expect(result.current.displayPage?.generation).toBe(4)
  act(result.current.refreshAfterEdit)
  expect(result.current.displayPage).toBeNull()
  await act(async () => requests[2].reject(new Error('timeout')))
  expect(result.current.displayPage).toBeNull()
})
