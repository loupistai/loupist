import { describe, expect, it } from 'vitest'
import {
  checkCompanionRequest,
  requirePairingScope
} from '@orca/test-host/shared/app-lifecycle/identity/loupist-mobile-companion'
import { isRpcResponse } from '@orca/test-host/shared/remote-runtime/rpc/rpc-response-shape'
import { RuntimeRpcReadStagedReplyParamsSchema } from '@orca/test-host/shared/remote-runtime/rpc/runtime-rpc-staged-reply'
import { WorktreePsParams } from '@orca/test-host/shared/rpc-contract/workspaces/worktree-query-params'
import {
  errorResponse,
  successResponse
} from '@orca/test-host/main/runtime/rpc/responses/rpc-response'
import { limitRuntimeRpcReplySize } from '@orca/test-host/main/runtime/rpc/server/runtime-rpc-reply-size-limit'
import { RuntimeRpcStagedReplies } from '@orca/test-host/main/runtime/rpc/server/runtime-rpc-staged-replies'
import {
  resolveWorktreeCatalogSnapshot,
  WorktreeCatalogRowHashes
} from '@orca/test-host/main/runtime/rpc/workspace-client-views/worktree-catalog-snapshot'
import { createBridgeReplyInParts } from '@orca/test-mobile/mobile-web-shell/bridge/client-state/bridge-client-reply-in-parts'
import {
  admitWorktreeCatalogResponse,
  WORKTREE_PS_FULL_LIMIT
} from '@orca/test-mobile/worktree/catalog/worktree-catalog-snapshot-client'

const WORKSPACES = 4_030

// Invented rows at the size of a busy desktop: a third of the workspaces live on paired servers,
// and one long-lived workspace carries hundreds of agents.
function inventedRows(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => {
    const repo = `repo-${index % 40}`
    const server = index % 3 === 0 ? `server-${index % 4}` : null
    const path = `/work/${repo}/workspace-${index}`
    return {
      worktreeId: `${repo}::${path}`,
      worktreeInstanceId: `instance-${index}-${'x'.repeat(24)}`,
      repoId: `${repo}-${'r'.repeat(20)}`,
      repo,
      branch: `feature/branch-name-${index}`,
      displayName: `Workspace number ${index}`,
      path,
      hostId: server ? `runtime:${server}` : 'local',
      liveTerminalCount: index % 5,
      hasAttachedPty: index % 5 > 0,
      unread: index % 9 === 0,
      isPinned: index % 50 === 0,
      linkedPR: null,
      lastActivityAt: 1_796_000_000_000 + index,
      // The desktop blanks the terminal preview before replying.
      preview: '',
      parent: { kind: 'none', detail: 'd'.repeat(150) },
      workspaceLineage: { parent: null, origin: 'o'.repeat(90) },
      notes: 'f'.repeat(1400),
      agents: Array.from({ length: index === 7 ? 940 : index % 2 }, (_agent, pane) => ({
        paneKey: `tab-${index}:${pane}:${'k'.repeat(60)}`,
        state: 'working',
        agentType: 'agent',
        updatedAt: index,
        activity: { listed: true, unread: false, detail: 'a'.repeat(110) },
        prompt: `Write the “report” for 张三 — ${'p'.repeat(150)}`,
        lastAssistantMessage: 'm'.repeat(160)
      }))
    }
  })
}

// Staging binds caller-read replies to the lifetime of one connection, even for the same device.
class CatalogSession extends AbortController {
  get readyState(): number {
    return this.signal.aborted ? 3 : 1
  }
}

function catalogReader(onFirstPart: () => void) {
  const meta = { runtimeId: 'desktop' }
  const device = 'desktop-reader'
  const replies = new RuntimeRpcStagedReplies(() => meta.runtimeId)
  const hashes = new WorktreeCatalogRowHashes()
  const catalog = { worktrees: inventedRows(WORKSPACES) }
  let connection = new CatalogSession()
  let requests = 0
  let sequence = 0
  const parts: string[] = []
  const bridge = createBridgeReplyInParts(
    async (method, params) => {
      const session = connection
      session.signal.throwIfAborted()
      const request = { id: String(++sequence), authToken: 'offline', method, params }
      let wire = ''
      const reply = (text: string) => {
        wire = text
      }
      const admitted = replies.admit(request, JSON.stringify(request), device, reply)
      if (admitted) {
        if (admitted.request.method !== 'worktree.ps') {
          throw new Error('Unexpected catalog request')
        }
        requests++
        const query = WorktreePsParams.parse(admitted.request.params)
        const snapshot = resolveWorktreeCatalogSnapshot(catalog, query, hashes)
        const respond = limitRuntimeRpcReplySize(
          request.id,
          reply,
          (id, code, message) => errorResponse(id, meta, code, message),
          admitted.stager(undefined, false, session.signal, session)
        )
        respond(JSON.stringify(successResponse(request.id, meta, snapshot)))
      } else {
        const { replyId } = RuntimeRpcReadStagedReplyParamsSchema.parse(params)
        parts.push(replyId)
        if (parts.length === 1) {
          onFirstPart()
        }
      }
      const response: unknown = JSON.parse(wire)
      if (!isRpcResponse(response)) {
        throw new Error('Invalid catalog envelope')
      }
      return response
    },
    () => !connection.signal.aborted
  )

  return {
    catalog,
    parts,
    requests: () => requests,
    retained: (id: string) => replies.read(device, id, 0) !== null,
    disconnect() {
      connection.abort()
      replies.dropSocket(connection)
    },
    reconnect() {
      connection = new CatalogSession()
      bridge.connectionChanged()
    },
    async read(afterSnapshotId: string | null = null) {
      const response = await bridge.sendRequest('worktree.ps', {
        limit: WORKTREE_PS_FULL_LIMIT,
        acceptRowDelta: true,
        afterSnapshotId
      })
      if (!response.ok) {
        throw new Error(response.error.code)
      }
      return admitWorktreeCatalogResponse(response.result, afterSnapshotId)
    }
  }
}

describe('desktop catalog paging', () => {
  it('admits desktop runtime access and refuses companion pairing', () => {
    expect(() => requirePairingScope('runtime')).not.toThrow()
    expect(() => requirePairingScope('mobile')).toThrow()
    expect(() => checkCompanionRequest('pairing.createOffer', { scope: 'mobile' })).toThrow()
    expect(() => checkCompanionRequest('desktop.openMobilePairing')).toThrow()
  })

  it('holds one snapshot across parts and serves changes relative to that base', async () => {
    const reader = catalogReader(() => {
      reader.catalog.worktrees = inventedRows(12)
    })
    const original = reader.catalog.worktrees
    const result = await reader.read()
    expect(reader.parts.length).toBeGreaterThan(1)
    expect(new Set(reader.parts).size).toBe(1)
    expect(reader.retained(reader.parts[0])).toBe(false)
    if (result.kind !== 'full' || !result.snapshotId) {
      throw new Error('Expected a full catalog with a snapshot id')
    }
    expect(result.worktrees).toHaveLength(WORKSPACES)
    expect(result.worktrees[7]).toEqual(original[7])
    expect(result.worktrees.at(-1)).toEqual(original.at(-1))
    expect(await reader.read(result.snapshotId)).toMatchObject({
      kind: 'delta',
      baseSnapshotId: result.snapshotId,
      rowsFromBase: Array.from({ length: 12 }, (_, index) => index)
    })
  })

  it('releases a partial reply on disconnect and requires a fresh read after reconnect', async () => {
    const reader = catalogReader(() => {
      expect(reader.retained(reader.parts[0])).toBe(true)
      reader.disconnect()
    })
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })
    expect(reader.parts).toHaveLength(1)
    const firstId = reader.parts[0]
    expect(reader.requests()).toBe(1)
    expect(reader.retained(firstId)).toBe(false)

    reader.reconnect()
    const result = await reader.read()
    expect(reader.requests()).toBe(2)
    expect(reader.parts[1]).not.toBe(firstId)
    if (result.kind !== 'full') {
      throw new Error('Expected a complete catalog after reconnect')
    }
    expect(result.worktrees).toHaveLength(WORKSPACES)
    expect(result.worktrees.at(-1)).toEqual(reader.catalog.worktrees.at(-1))
  })
})
