import { workerPaths } from './test-workers.test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalSnapshot } from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  LoupistExecutionParams,
  type Call,
  type ExecutionRequest
} from '../../shared/rpc-contract/loupist-execution-params'
import { execute, type ExecutionHost } from './invocation'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import { ReceiptClient } from './receipt-client'
import { Receipts, type Run } from './receipts'
import { verifyTurn, verifyTurnInterrupt } from './turns'

const target = {
  version: 1,
  workspaceId: 'folder:fixture',
  sessionId: createOrcaSessionId(() => 'session_1')
} as const
const call: Call = {
  ...target,
  action: 'call',
  mode: 'result',
  requestId: 'one',
  input: 'fixture',
  agent: 'codex',
  queue: true,
  schemaVersion: 1,
  deadline: 4102444800000,
  schema: {
    type: 'object',
    required: ['valid'],
    properties: { valid: { type: 'boolean' } },
    additionalProperties: false
  }
}
const show = { ...target, action: 'show', requestId: 'one' } as const
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'loupist-receipts-'))
  dirs.push(dir)
  const path = join(dir, 'loupist', 'execution-v1.sqlite')
  const sent: Run[] = []
  const stops: string[] = []
  const settings = {
    revoked: false,
    offline: false,
    asking: false,
    epoch: 'first',
    agent: 'codex',
    fence: 3
  }
  let journal: AgentJournalSnapshot | undefined
  const host: ExecutionHost = {
    principal: {
      workspaceId: target.workspaceId,
      hostId: 'host',
      projectId: 'project',
      viewerId: 'viewer',
      callerKey: 'caller'
    },
    sessionId: target.sessionId,
    check: () => {
      if (settings.revoked) {
        throw new Error('denied')
      }
      return settings
    },
    epoch: async () => settings.epoch,
    submit: async (run, _body, admitting, beforeRun) => {
      await beforeRun()
      admitting()
      sent.push(run)
      throw new Error('lost reply')
    },
    observe: async () =>
      journal && !settings.offline
        ? { card: null, journal, asking: async () => (settings.asking ? 'permission' : null) }
        : null,
    wait: async () => {},
    interrupt: async (run, reserve) => {
      const observed = await host.observe(run)
      if (!observed) {
        throw new Error('not_cancellable')
      }
      await reserve(await verifyTurn(run, observed))
      stops.push(run.binding.turnId)
      throw new Error('lost stop')
    }
  }
  const send = async (request: ExecutionRequest) => {
    const receipts = new ReceiptClient(dir, () =>
      spawnWorkerThread(workerPaths.receipts, {
        name: 'loupist-receipts',
        workerData: { directory: dir }
      })
    )
    try {
      return await execute(host, receipts, LoupistExecutionParams.parse(request))
    } finally {
      await receipts.close()
    }
  }
  function publish(running = false, turnId = 'native-turn', text?: string) {
    const run = sent[0]!
    const { operationId, fingerprint } = run.chat
    const userItemId = agentJournalSubmissionKey(operationId)
    const row = { revision: 1, observedAt: 1 }
    journal = {
      sessionId: target.sessionId,
      cursor: { epoch: 'first', sequence: 3 },
      submissions: [
        {
          clientMessageId: operationId,
          payloadFingerprint: fingerprint,
          fence: 3,
          dispatchState: 'accepted',
          providerItemId: null,
          submittedAt: 1,
          resolvedAt: 2,
          reason: null
        }
      ],
      items: [
        {
          ...row,
          sequence: 1,
          itemId: userItemId,
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'fixture' }] }
        },
        {
          ...row,
          sequence: 2,
          itemId: 'turn',
          body: {
            kind: 'turn',
            turnId,
            userItemId,
            ...(running
              ? { state: 'running' as const }
              : { state: 'completed' as const, outcome: 'success' as const })
          }
        },
        {
          ...row,
          sequence: 3,
          itemId: 'answer',
          turnScope: { kind: 'turn', turnItemId: 'turn' },
          body: {
            kind: 'message',
            role: 'assistant',
            blocks: [
              {
                type: 'text',
                text:
                  text ??
                  JSON.stringify({
                    type: 'loupist.result',
                    version: 1,
                    runId: run.runId,
                    result: { valid: true }
                  })
              }
            ]
          }
        }
      ]
    }
    return journal
  }
  return { path, send, publish, sent, settings, host, stops }
}

test('a committed request survives an offline handoff, lost reply, concurrent replay and reopen', async () => {
  const { send, settings, sent, publish } = fixture()
  settings.offline = true
  const [first, other] = await Promise.all([send(call), send(call)])
  expect(first).toEqual(other)
  expect(first.status).toBe('unknown')
  expect(await send(show)).toEqual(first)
  await expect(send({ ...call, input: 'changed' })).rejects.toThrow('conflict')
  settings.offline = false
  publish()
  const query = { ...target, action: 'results', runId: first.runId } as const
  expect(await send(query)).toMatchObject({ result: { valid: true }, status: 'completed' })
  expect(await send(call)).toMatchObject({ status: 'completed' })
  const claim = { ...query, action: 'claim', requestId: 'one' } as const
  await expect(send({ ...claim, requestId: 'other' })).rejects.toThrow('mismatch')
  expect(await send(claim)).toMatchObject({ claimed: true, result: { valid: true } })
  expect(await send(claim)).not.toHaveProperty('result')
  expect(await send(query)).toMatchObject({ claimed: true, result: { valid: true } })
  expect(sent).toHaveLength(1)
})

test('the durable reservation precedes the native handoff and survives loss before admission', async () => {
  const { send, host, path } = fixture()
  let reserved = false
  host.submit = async () => {
    const other = new Receipts(path)
    try {
      reserved = other.transaction(
        (db) => db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n === 1
      )
    } finally {
      other.close()
    }
    throw new Error('offline')
  }
  const receipt = await send(call)
  expect(reserved).toBe(true)
  let resent = false
  host.submit = async () => {
    resent = true
    return 'queued'
  }
  expect(await send(call)).toEqual(receipt)
  expect(resent).toBe(false)
})

test('a fence change before admission leaves a failed receipt across reopen', async () => {
  const { send, settings, host, sent } = fixture()
  const submit = host.submit
  host.submit = async (...args) => {
    settings.fence++
    return submit(...args)
  }
  const receipt = await send(call)
  expect(receipt).toMatchObject({ status: 'failed', revision: 2 })
  expect(await send(call)).toEqual(receipt)
  expect(sent).toHaveLength(0)
})

test('revocation during wait and a changed caller, host, workspace, agent or epoch block reads', async () => {
  const { send, host, publish, settings } = fixture()
  const { runId } = await send(call)
  publish()
  const results = { ...target, action: 'results', runId } as const
  for (const name of ['hostId', 'viewerId', 'projectId', 'callerKey', 'workspaceId'] as const) {
    const prior = host.principal[name]
    host.principal[name] = 'other'
    await expect(send(results)).rejects.toThrow('denied')
    host.principal[name] = prior
  }
  host.wait = async () => {
    settings.revoked = true
  }
  await expect(send({ ...target, action: 'wait', timeoutMs: 2, runId })).rejects.toThrow('denied')
  await expect(send(call)).rejects.toThrow('denied')
  settings.revoked = false
  settings.agent = 'different'
  await expect(send(results)).rejects.toThrow('stale')
  settings.agent = 'codex'
  settings.epoch = 'rewound'
  await expect(send(results)).rejects.toThrow('stale')
})

test('an unanswered confirmation survives reopen and only its original exclusive turn can finish', async () => {
  const { send, settings, sent, publish } = fixture()
  const { runId } = await send(call)
  publish()
  settings.asking = true
  const claim = { ...target, action: 'claim', runId, requestId: 'one' } as const
  expect(await send(claim)).toMatchObject({ status: 'awaiting_confirmation', claimed: false })
  expect(await send(call)).toMatchObject({ status: 'awaiting_confirmation' })
  settings.asking = false
  publish(false, 'other-turn')
  expect(await send(claim)).toMatchObject({ status: 'unverified', claimed: false })
  expect(sent).toHaveLength(1)
})

test('a stored result cannot be read or claimed without the same live evidence', async () => {
  const { send, publish, settings } = fixture()
  const { runId } = await send(call)
  publish()
  const results = { ...target, action: 'results', runId } as const
  const claim = { ...results, action: 'claim', requestId: 'one' } as const
  expect(await send(results)).toMatchObject({ result: { valid: true } })
  settings.offline = true
  await expect(send(results)).rejects.toThrow('unverified')
  settings.offline = false
  publish(false, 'another-turn')
  await expect(send(claim)).rejects.toThrow('unverified')
  publish(
    false,
    'native-turn',
    JSON.stringify({
      type: 'loupist.result',
      version: 1,
      runId,
      result: { valid: false }
    })
  )
  await expect(send(results)).rejects.toThrow('unverified')
  expect(await send(show)).toMatchObject({ claimed: false })
})

test('without a turn-only interrupt the stop leaves the run and later result intact', async () => {
  const { send, host, publish } = fixture()
  await send(call)
  publish(true)
  const running = await send(show)
  delete host.interrupt
  const stop = {
    ...target,
    action: 'cancel',
    runId: running.runId,
    requestId: 'stop',
    revision: running.revision
  } as const
  await expect(send(stop)).rejects.toThrow('not_cancellable')
  expect(await send(show)).toEqual(running)
  publish()
  expect(await send({ ...target, action: 'results', runId: running.runId })).toMatchObject({
    status: 'completed',
    result: { valid: true }
  })
})

test('a later active turn cannot be interrupted with the earlier receipt', async () => {
  const { send, publish, stops } = fixture()
  await send(call)
  publish(true)
  const { runId, revision } = await send(show)
  publish(true, 'other-users-turn')
  const stop = { ...target, action: 'cancel', runId, requestId: 'stop', revision } as const
  await expect(send(stop)).rejects.toThrow('not_cancellable')
  expect(stops).toEqual([])
  expect(await send(show)).toMatchObject({ status: 'unverified' })
})

test('a refused interrupt stays distinguishable from a lost reply through replay', async () => {
  const { send, publish, host } = fixture()
  await send(call)
  publish(true)
  const { runId, revision } = await send(show)
  host.interrupt = async (run, reserve) => {
    await reserve(await verifyTurn(run, (await host.observe(run))!))
    return 'refused'
  }
  const stop = { ...target, action: 'cancel', runId, requestId: 'stop', revision } as const
  const receipt = await send(stop)
  expect(receipt).toMatchObject({ status: 'cancel_requested', stopRefused: true })
  delete host.interrupt
  expect(await send(stop)).toEqual(receipt)
  publish()
  expect(await send({ ...target, action: 'results', runId })).not.toHaveProperty('result')
})

test('an ambiguous Claude interrupt stays pending across replay without a second handoff', async () => {
  const { send, settings, host, publish, stops } = fixture()
  settings.agent = 'claude'
  await send({ ...call, agent: 'claude' })
  publish(true)
  const { runId, revision } = await send(show)
  host.interrupt = async (run, reserve) => {
    await reserve(await verifyTurn(run, (await host.observe(run))!))
    stops.push(run.binding.turnId)
    return verifyTurnInterrupt(run.agent, run.binding.turnId, { cancelled: false, refusal: {} })
  }
  const stop = { ...target, action: 'cancel', runId, requestId: 'stop', revision } as const
  await expect(send(stop)).rejects.toThrow('unverified')
  const replay = await send(stop)
  expect(replay).toMatchObject({ status: 'cancel_requested', revision: revision + 1 })
  expect(replay).not.toHaveProperty('stopRefused')
  expect(stops).toEqual(['native-turn'])
})

test('a fence change during stop reservation records refusal without interrupting', async () => {
  const { send, publish, host, settings, stops } = fixture()
  await send(call)
  publish(true)
  const { runId, revision } = await send(show)
  host.interrupt = async (run, reserve) => {
    const pending = reserve(await verifyTurn(run, (await host.observe(run))!))
    settings.fence++
    await pending
    stops.push(run.binding.turnId)
    return 'requested'
  }
  const stop = { ...target, action: 'cancel', runId, requestId: 'stop', revision } as const
  const receipt = await send(stop)
  expect(receipt).toMatchObject({ status: 'cancel_requested', stopRefused: true })
  expect(await send(stop)).toEqual(receipt)
  expect(stops).toEqual([])
})

test('a lost stop never retargets or admits a racing answer', async () => {
  const { send, publish, stops } = fixture()
  await send(call)
  publish(true)
  const { runId, revision } = await send(show)
  const stop = { ...target, action: 'cancel', runId, requestId: 'stop', revision } as const
  await expect(send({ ...stop, revision: revision + 1 })).rejects.toThrow('not_cancellable')
  await expect(send(stop)).rejects.toThrow('lost stop')
  publish()
  expect(await send(stop)).toMatchObject({ status: 'cancel_requested' })
  expect(await send({ ...target, action: 'results', runId })).not.toHaveProperty('result')
  expect(stops).toEqual(['native-turn'])
})

test('ordinary prose, nonconforming outputs and other runs cannot continue a program', async () => {
  for (const value of [
    'done',
    '{"valid":true}',
    'wrong-run',
    'wrong-version',
    'wrong-type',
    'extra',
    'large',
    'prototype'
  ]) {
    const { send, publish } = fixture()
    const { runId } = await send(call)
    const frame = JSON.stringify({
      type: 'loupist.result',
      version: value === 'wrong-version' ? 2 : 1,
      runId: value === 'wrong-run' ? 'other' : runId,
      result: {
        valid: value === 'wrong-type' ? 'true' : true,
        ...(value === 'extra' ? { other: 1 } : {})
      }
    })
    publish(
      false,
      undefined,
      value === 'done' || value.startsWith('{')
        ? value
        : value === 'large'
          ? ' '.repeat(16385) + frame
          : value === 'prototype'
            ? frame.replace('true', 'true,"__proto__":true')
            : frame
    )
    expect(
      await send({ ...target, action: 'claim', requestId: 'one', runId }),
      value
    ).toMatchObject({ status: 'invalid_result', claimed: false })
  }
})

test('edited, shared and unverified deliveries cannot yield a typed result', async () => {
  for (const cause of [
    'shared',
    'edited',
    'unknown',
    'wrong-epoch',
    'recovered',
    'failure',
    'child',
    'ambiguous'
  ]) {
    const { send, publish } = fixture()
    const { runId } = await send(call)
    const journal = publish()
    const entry = journal.submissions[0]!
    if (cause === 'shared') {
      journal.submissions.push({
        ...entry,
        clientMessageId: 'other',
        answeredInTurn: { turnItemId: 'turn', via: 'steer' }
      })
    }
    if (cause === 'edited') {
      entry.payloadFingerprint = 'edited'
    }
    if (cause === 'unknown') {
      entry.dispatchState = 'unknown'
    }
    if (cause === 'wrong-epoch') {
      journal.cursor.epoch = 'replaced'
    }
    if (cause === 'recovered') {
      entry.recovered = true
    }
    if (cause === 'child') {
      journal.items[2]!.agentId = 'child'
    }
    const turn = journal.items[1]!.body
    if (cause === 'ambiguous' && turn.kind === 'turn') {
      journal.items.push({
        ...journal.items[1]!,
        itemId: 'other',
        body: { ...turn, turnId: 'other' }
      })
    }
    if (cause === 'failure' && turn.kind === 'turn') {
      turn.outcome = 'failure'
    }
    expect(await send({ ...target, action: 'results', runId }), cause).not.toHaveProperty('result')
  }
})

test('wire validation rejects authority, implicit queuing and incomplete result contracts before admission', () => {
  for (const extra of [
    { sessionId: 'term_other' },
    { queue: false },
    { callerKey: 'injected' },
    { schemaVersion: 2 },
    { deadline: undefined },
    { workspaceId: '' },
    { input: '  ' },
    { schema: { type: 'object', additionalProperties: true } }
  ]) {
    expect(LoupistExecutionParams.safeParse({ ...call, ...extra }).success).toBe(false)
  }
})

test('expiration and dispatch-only mode prevent continuation', async () => {
  const { send, publish, sent } = fixture()
  await expect(send({ ...call, deadline: 1 })).rejects.toThrow('expired')
  expect(sent).toHaveLength(0)
  const { runId } = await send({
    ...target,
    agent: 'codex',
    queue: true,
    input: 'dispatch',
    requestId: 'one',
    action: 'call',
    mode: 'dispatch'
  })
  publish()
  const claim = await send({ ...target, action: 'claim', runId, requestId: 'one' })
  expect(claim).toMatchObject({ status: 'completed', claimed: false })
  expect(claim).not.toHaveProperty('result')
})

test('concurrent claims across connections release at most one continuation', async () => {
  const { send, publish } = fixture()
  const { runId } = await send(call)
  publish()
  await send(show)
  const request = { ...target, action: 'claim', requestId: 'one', runId } as const
  const replies = await Promise.allSettled([send(request), send(request)])
  expect(replies.filter((r) => r.status === 'fulfilled' && 'result' in r.value)).toHaveLength(1)
  expect(await send(request)).not.toHaveProperty('result')
})

test('a queued card may hand off once, with exactly the admitted body', async () => {
  for (const edited of [false, true]) {
    const { send, publish } = fixture()
    const { runId } = await send(call)
    const journal = publish()
    const entry = journal.submissions[0]!
    entry.queuedMessageId = entry.clientMessageId
    entry.clientMessageId = 'handoff'
    if (edited) {
      entry.payloadFingerprint = 'edited'
    }
    const turn = journal.items[1]!.body
    journal.items[0]!.itemId = agentJournalSubmissionKey('handoff')
    if (turn.kind === 'turn') {
      turn.userItemId = journal.items[0]!.itemId
    }
    expect(await send({ ...target, action: 'results', runId })).toMatchObject(
      edited ? { status: 'unverified' } : { status: 'completed', result: { valid: true } }
    )
  }
})

test('two concurrent cancellations may reserve and interrupt the bound turn only once', async () => {
  const { send, publish, stops } = fixture()
  await send(call)
  publish(true)
  const { runId, revision } = await send(show)
  const stop = { ...target, action: 'cancel', runId, requestId: 'stop', revision } as const
  await Promise.allSettled([send(stop), send(stop)])
  expect(stops).toEqual(['native-turn'])
  expect(await send(stop)).toMatchObject({ status: 'cancel_requested', revision: revision + 1 })
  await expect(send({ ...stop, requestId: 'other' })).rejects.toThrow('conflict')
  expect(stops).toEqual(['native-turn'])
})

test('a later receipt transition invalidates the synchronous final admission check', async () => {
  const { send, sent, publish, host } = fixture()
  let handedOff = false
  host.submit = async (run, _body, admitting, beforeRun) => {
    await beforeRun()
    sent.push(run)
    publish(true)
    await send(show)
    admitting()
    handedOff = true
    return 'submitted'
  }
  const result = await send(call)
  expect(result.status).toBe('running')
  expect(handedOff).toBe(false)
  expect(await send(call)).toEqual(result)
})
