import { workerPaths } from '../test-workers.test-fixture'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'
import { workerDirectory } from '../worker-directory.test-fixture'
import Database from '../../sqlite/sync-database'
import { createInvestmentV1 } from '../upgrade/investment.test-fixture'
import { upgradeInvestment } from '../upgrade/investment'
import { key } from '../contract'
import type { Identity } from '../knowledge-boundary'
import { sourceRevision, verifyProposal } from '../world/proposal'
import { processingDigest, processingOwner, processingRevision } from './contract'
import type { ProcessingCommand, ProcessingSnapshot } from './settings'

it('compacts a full extraction journal without losing replay protection or unreviewed proposals', async () => {
  const directory = workerDirectory('loupist-processing-')
  const actor: Identity = {
    actor: 'user',
    ownerKind: 'project',
    sessionId: 'desktop',
    storeWorkspaceId: 'workspace',
    epoch: 'first',
    principal: {
      hostId: 'host',
      viewerId: 'viewer',
      projectId: 'project',
      workspaceId: 'workspace',
      callerKey: key('desktop.reader', 'desktop', 'world', 'first')
    }
  }
  const fresh = {
    ...actor,
    epoch: 'new',
    principal: { ...actor.principal, callerKey: key('desktop.reader', 'desktop', 'world', 'new') }
  }
  const config = { scopeEpoch: '1', configRevision: '1' }
  const owner = processingOwner('test', actor)
  const route = { provider: 'test', model: 'model' }
  const stamp = 'a'.repeat(64)
  const preference = { route, stamp, configuration: key('processing.configuration', config) }
  const revision = key('processing.preference', owner, 2, preference, preference.configuration)
  const receipts = Array.from({ length: 1024 }, () => ({
    requestId: randomUUID(),
    runId: randomUUID(),
    digest: stamp,
    caller: key('processing.caller', actor),
    revision,
    status: 'failed'
  }))
  const json = JSON.stringify({ version: 1, owner, generation: 2, preference, receipts })
  const path = join(directory, 'loupist.sqlite')
  let worker: Worker | undefined
  try {
    const db = createInvestmentV1(path)
    try {
      db.prepare("INSERT INTO records VALUES('journal',?,1,?)").run(
        owner,
        Buffer.from(key('processing.settings', json) + json)
      )
    } finally {
      db.close()
    }
    upgradeInvestment(path)
    const outfile = workerPaths.settings
    worker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads')
      const { processingTurn } = require(workerData.outfile)
      parentPort.on('message', async ({ actor, command }) => {
        try {
          parentPort.postMessage(await processingTurn(workerData.directory, 'test', actor,
            workerData.config, command, () => {}, () => {}))
        } catch (error) {
          parentPort.postMessage({ error: error.message })
        }
      })`,
      { eval: true, workerData: { directory, config, outfile } }
    )
    const turn = async (command: ProcessingCommand, user = actor): Promise<ProcessingSnapshot> => {
      const reply = once(worker!, 'message')
      worker!.postMessage({ command, actor: user })
      const [result] = await reply
      if (result.error) {
        throw new Error(result.error)
      }
      return result
    }
    const source = { source: 'X makes Y', start: 0, end: 9 }
    const fact = { ...source, title: 'Passage' }
    const labels = { from: 'X', relation: 'makes', to: 'Y' }
    const head = 'b'.repeat(64)
    const initial = await turn({ op: 'read' })
    expect(initial).toMatchObject({ mode: 'model', backgroundGrant: false, preference })
    const inputRevision = processingRevision(initial, stamp)
    const reserve = async () => {
      const runId = randomUUID()
      const requestId = randomUUID()
      const digest = processingDigest(
        actor,
        { ...source, requestId, revision: inputRevision },
        route,
        runId
      )
      await turn({ op: 'reserve', requestId, runId, digest, revision })
      return {
        runId,
        requestId,
        proposalId: requestId,
        revision: inputRevision,
        route,
        labels,
        head,
        sourceRevision: sourceRevision(fact)
      }
    }
    const first = await reserve()
    const second = await reserve()
    const finish = (runId: string) =>
      ({
        op: 'finish',
        runId,
        revision,
        status: 'completed',
        proposal: key('processing.proposal', labels)
      }) as const
    await expect(turn(finish(first.runId), fresh)).rejects.toThrow('stale')
    await turn(finish(second.runId))
    const batch: ProcessingCommand = {
      op: 'readMany',
      revision,
      runIds: [second.runId, first.runId, randomUUID(), second.runId]
    }
    const statuses = async (user: Identity) =>
      (await turn(batch, user)).reviews?.map((row) => row?.status)
    expect(await statuses(actor)).toEqual(['completed', 'unknown', undefined, 'completed'])
    expect(await statuses(fresh)).toEqual(['completed', undefined, undefined, 'completed'])
    expect(await statuses({ ...fresh, storeWorkspaceId: 'other' })).toEqual([
      undefined,
      undefined,
      undefined,
      undefined
    ])
    await expect(
      turn({ ...batch, runIds: Array.from({ length: 65 }, () => first.runId) })
    ).rejects.toThrow()
    await turn(finish(first.runId))
    await expect(turn(finish(first.runId))).rejects.toThrow('stale')
    const lookup = { op: 'read', runId: first.runId } as const
    const snapshot = await turn(lookup, fresh)
    expect(snapshot.selected?.requestId).toBe(first.requestId)
    expect((await turn(lookup)).last?.runId).toBe(second.runId)
    verifyProposal(fresh, snapshot, first, fact, head)
    expect(() =>
      verifyProposal(fresh, snapshot, first, { ...fact, source: 'X makes Z' }, head)
    ).toThrow('stale')
    expect((await turn(lookup, { ...fresh, storeWorkspaceId: 'other' })).selected).toBeUndefined()
    expect(
      (await turn(lookup, { ...fresh, principal: { ...fresh.principal, callerKey: 'other' } }))
        .selected
    ).toBeUndefined()
    for (const requestId of [receipts[0].requestId, first.requestId]) {
      await expect(
        turn({ op: 'reserve', runId: randomUUID(), requestId, digest: stamp, revision })
      ).rejects.toThrow('conflict')
    }
    expect(
      (await turn({ op: 'configure', mode: 'model', revision, preference })).backgroundGrant
    ).toBe(true)
    expect((await turn(lookup, fresh)).selected).toBeUndefined()
    await expect(turn(batch)).rejects.toThrow('stale')
    const check = new Database(path, { readonly: true })
    try {
      expect(check.prepare('SELECT count(*) AS n FROM processing_receipts').get()?.n).toBe(1026)
    } finally {
      check.close()
    }
  } finally {
    await worker?.terminate()
    await rm(directory, { recursive: true, force: true })
  }
})
