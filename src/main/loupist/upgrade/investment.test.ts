import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { key } from '../contract'
import { preventReplay, readReceipt, readSettings } from '../processing/store'
import { connect } from '../storage/database'
import { workerDirectory } from '../worker-directory.test-fixture'
import { createInvestmentV1 } from './investment.test-fixture'
import { upgradeInvestment } from './investment'
import { resources } from './plan'

it('keeps archived proposal placeholders separate from preferences and preserves all explicit session opt-outs', async () => {
  const directory = workerDirectory('loupist-processing-')
  const path = join(directory, 'loupist.sqlite')
  const owner = 'a'.repeat(64)
  const second = 'b'.repeat(64)
  const record = {
    requestId: randomUUID(),
    runId: randomUUID(),
    digest: owner,
    caller: owner,
    revision: second,
    status: 'completed',
    closed: true,
    proposal: owner
  }
  const previous = randomUUID()
  const failed = randomUUID()
  const sessions = Object.fromEntries(Array.from({ length: 550 }, () => [randomUUID(), false]))
  const settings = (owner: string, preference: string | null, receipts: unknown[]) => {
    const json = JSON.stringify({ version: 2, owner, generation: 8, preference, receipts })
    return Buffer.from(key('processing.settings', json) + json)
  }
  try {
    const db = createInvestmentV1(path)
    try {
      const put = db.prepare("INSERT INTO records VALUES('journal',?,1,?)")
      put.run(owner, settings(owner, 'auto', []))
      put.run(second, settings(second, null, []))
      put.run(key('processing.request.index', owner, record.requestId), Buffer.from(record.runId))
      put.run(key('processing.run.index', owner, record.runId), settings(owner, null, [record]))
      put.run(key('processing.request.index', owner, previous), Buffer.from(failed))
      put.run(key('processing.run.index', owner, failed), Buffer.from('failed'))
      db.prepare("INSERT INTO records VALUES('chat_knowledge','workspace',7,?)").run(
        Buffer.from(JSON.stringify({ defaultEnabled: false, worldReuseScope: owner, sessions }))
      )
      db.prepare("INSERT INTO changes VALUES(122,'portfolio','ledger',9)").run()
      db.prepare("INSERT INTO changes VALUES(123,'chat_knowledge','workspace',7)").run()
    } finally {
      db.close()
    }
    await expect(connect(directory)).rejects.toThrow('Unsupported or damaged database')
    upgradeInvestment(path)
    const after = readFileSync(path)
    upgradeInvestment(path)
    expect(readFileSync(path).equals(after)).toBe(true)
    const target = new Database(path, { readonly: true })
    try {
      expect(readSettings(target, owner)).toMatchObject({
        mode: 'unset',
        backgroundGrant: false,
        preference: null
      })
      expect(readSettings(target, second)).toMatchObject({
        mode: 'chat',
        backgroundGrant: false,
        preference: null
      })
      expect(readReceipt(target, owner, record.runId)).toEqual(record)
      expect(() => preventReplay(target, owner, previous, randomUUID())).toThrow('conflict')
      expect(() => preventReplay(target, owner, randomUUID(), failed)).toThrow('conflict')
      expect(() => preventReplay(target, second, previous, failed)).not.toThrow()
      expect(
        target
          .prepare(
            "SELECT version,CAST(body AS TEXT) AS contents FROM records WHERE family='chat_knowledge'"
          )
          .get()
      ).toEqual({ version: 8, contents: JSON.stringify({ defaultEnabled: false, sessions }) })
      expect(target.prepare('SELECT cursor,version FROM changes ORDER BY cursor').all()).toEqual([
        { cursor: 122, version: 122 }
      ])
    } finally {
      target.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('rolls back schema and record changes when a processing envelope has the wrong owner', () => {
  const directory = workerDirectory('loupist-invalid-')
  const path = join(directory, 'loupist.sqlite')
  try {
    const db = createInvestmentV1(path)
    try {
      const json = JSON.stringify({
        version: 2,
        owner: 'a'.repeat(64),
        generation: 1,
        preference: null,
        receipts: []
      })
      db.prepare("INSERT INTO records VALUES('journal',?,1,?)").run(
        'b'.repeat(64),
        Buffer.from(key('processing.settings', json) + json)
      )
      db.prepare("INSERT INTO records VALUES('watch',?,1,?)").run(
        'b'.repeat(64),
        Buffer.from(JSON.stringify({ formatVersion: 1, scope: 'b'.repeat(64), rows: [] }))
      )
    } finally {
      db.close()
    }
    const before = readFileSync(path)
    expect(() => upgradeInvestment(path)).toThrow('Unsupported or damaged database')
    expect(readFileSync(path).equals(before)).toBe(true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('upgrades existing program approvals once without granting login or server access', () => {
  const directory = workerDirectory('loupist-program-upgrade-')
  const path = join(directory, 'loupist.sqlite')
  try {
    createInvestmentV1(path).close()
    upgradeInvestment(path)
    const db = new Database(path)
    const row = {
      id: randomUUID(),
      revision: randomUUID(),
      approvedDigest: 'd'.repeat(64),
      name: 'Feed',
      kind: 'daemon',
      command: 'python',
      args: ['feed.py'],
      cwd: '.',
      status: 'stopped'
    }
    try {
      db.exec(
        "PRAGMA user_version=2;UPDATE imports SET digest='investment-v2' WHERE family='investment' AND scope='*'"
      )
      db.prepare("INSERT INTO records VALUES('programs','scope',7,?)").run(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            workspace: 'folder:demo',
            items: [{ ...row, background: true, remoteSession: 'invalid' }]
          })
        )
      )
    } finally {
      db.close()
    }
    upgradeInvestment(path)
    upgradeInvestment(path)
    const fresh = new Database(path, { readonly: true })
    try {
      const result = fresh
        .prepare("SELECT version,CAST(body AS TEXT) AS body FROM records WHERE family='programs'")
        .get()
      expect(result?.version).toBe(8)
      expect(JSON.parse(String(result?.body))).toEqual({
        schemaVersion: 2,
        workspace: 'folder:demo',
        items: [row]
      })
    } finally {
      fresh.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('snapshots only the investment database for a v2 upgrade but keeps concurrent Knowledge upgrades covered', () => {
  const profile = { id: 'p', createdAt: 1, lens: [], legacy: [] }
  const files = (stores: { investment: number; knowledge?: number }) =>
    resources('.', {
      profiles: [{ ...profile, stores }],
      changed: true,
      knowledge: !!stores.knowledge,
      keybindings: false
    }).filter((path) => path.startsWith('profiles/'))
  expect(files({ investment: 2 })).toEqual(['profiles/p/loupist.sqlite'])
  expect(files({ investment: 2, knowledge: 1 })).toEqual([
    'profiles/p/loupist.sqlite',
    'profiles/p/loupist/knowledge-v1.sqlite'
  ])
})
