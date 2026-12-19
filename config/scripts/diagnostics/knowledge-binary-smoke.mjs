import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'

export function registerSourceHooks() {
  const src = new URL('../../../src/', import.meta.url)
  registerHooks({
    load(url, ctx, next) {
      const result = next(url, ctx)
      if (url.endsWith('/windows-security-addon.ts')) {
        const source =
          typeof result.source === 'string'
            ? result.source
            : new TextDecoder().decode(result.source)
        return {
          ...result,
          source: `const __filename=import.meta.filename, __dirname=import.meta.dirname;\n${source}`
        }
      }
      return result
    },
    resolve(spec, ctx, next) {
      const local = ctx.parentURL?.startsWith(src.href) && /^\.{1,2}\//.test(spec)
      return next(local && !spec.split('/').at(-1).includes('.') ? `${spec}.ts` : spec, ctx)
    }
  })
}

export async function prepareWindows(directory, storePath, phase) {
  if (process.platform === 'win32' && phase === 'stage') {
    const security = createRequire(import.meta.url)('@orca/windows-security')
    const { hardenedDaclSddl } =
      await import('../../../src/shared/secure-storage/windows-secure-dacl.ts')
    security.setDaclSddl(directory, hardenedDaclSddl(security.currentUserSid(), true))
    await writeFile(storePath, '', { flag: 'wx' })
  }
}

export async function verifyBinary(module, identity, directory) {
  const { binaryEnvelope } = await import('../../../src/main/loupist/knowledge-addon.ts')
  const path = join(directory, 'binary.sqlite')
  const session = randomUUID()
  const invoke = (command) => JSON.parse(module.knowledgeV1(JSON.stringify({ session, command })))
  assert.equal(invoke({ op: 'open', path }).Ok, 1)
  try {
    const scope = JSON.stringify({ hostId: 'local', owner: { project: 'fixture' } })
    const doc = {
      settings: {
        fields: {
          version: 1,
          fields: [{ id: 'item', kind: 'text', label: 'Item' }],
          view: null,
          operations: []
        }
      },
      pins: []
    }
    const db = new DatabaseSync(path)
    try {
      db.prepare('INSERT INTO scope_access VALUES(?,?,1,1)').run(scope, identity.principal.viewerId)
      db.prepare(
        "INSERT INTO config(scope,revision,parent,document,preview_hash,approved_by,request_id) VALUES(?,1,0,?,'a','b','c')"
      ).run(scope, JSON.stringify(doc))
    } finally {
      db.close()
    }
    const word = new Int32Array(new SharedArrayBuffer(4))
    const author = { op: 'author', identity, version: 1, scopeEpoch: '1', configRevision: '1' }
    const { verifyImportPreviews } = await import('./knowledge-import-smoke.ts')
    verifyImportPreviews((operation) => {
      const command = {
        ...author,
        action: 'journal',
        request: { destination: 'd'.repeat(64), view: 'world', operation }
      }
      const reply = JSON.parse(module.knowledgeV1(JSON.stringify({ session, command }), word))
      assert.ok('Ok' in reply, JSON.stringify(reply))
      return reply.Ok
    })
    await verifyWorldQueries((command) => {
      const bytes = binaryEnvelope(
        Buffer.from(JSON.stringify({ session, command: { ...author, ...command } }))
      )
      const reply = JSON.parse(module.knowledgeBinaryV1(bytes, word))
      assert.ok('Ok' in reply, JSON.stringify(reply))
      return reply.Ok
    }, identity.principal.viewerId)
    const source = `${'\t'.repeat(65533)}한`
    const object = {
      sourceId: 'a'.repeat(64),
      objectId: 'b'.repeat(64),
      revision: 'c'.repeat(64),
      representation: 'text'
    }
    const command = {
      ...author,
      action: 'capture',
      object,
      source,
      selection: { start: 65533, end: 65536 },
      routeId: `world.${object.sourceId}.65533.65536`
    }
    const payload = Buffer.from(JSON.stringify({ session, command }))
    assert.ok(payload.length > 131072)
    const bytes = binaryEnvelope(payload)
    assert.throws(() => module.knowledgeV1(payload.toString(), word))
    const dispatch = (input) => JSON.parse(module.knowledgeBinaryV1(input, word))
    assert.equal(
      dispatch(bytes).Ok.pin.selectedDigest,
      createHash('sha256').update('한').digest('hex')
    )
    for (const offset of [4, 10, 43, bytes.length - 1]) {
      const corrupt = Buffer.from(bytes)
      corrupt[offset] ^= 1
      assert.deepEqual(dispatch(corrupt), { Err: 'invalid' })
    }
    Atomics.store(word, 0, 1)
    assert.deepEqual(dispatch(bytes), { Err: 'denied' })
  } finally {
    invoke({ op: 'close' })
  }
}

async function verifyWorldQueries(invoke, author) {
  const { worldPage } = await import('../../../src/shared/loupist/world-query.ts')
  const { discloseWorldPage } = await import('../../../src/main/loupist/knowledge/disclosure.ts')
  const journal = (operation) =>
    invoke({
      action: 'journal',
      request: { view: 'world', destination: 'd'.repeat(64), operation }
    })
  let { generation, stamp, digest } = journal({ kind: 'manifest' })
  assert.equal(digest, createHash('sha256').update('').digest('hex'))
  for (const [from, to, source, restricted] of [
    ['서울전자', 'Taiwan', 'Café 臺灣', false],
    ['Taiwan', 'Factory', 'Supplier', false],
    ['Taiwan', 'Private', 'hidden instruction', true]
  ]) {
    const requestId = randomUUID()
    const fingerprint = createHash('sha256').update(requestId).digest('hex')
    const end = Buffer.byteLength(source)
    const object = {
      sourceId: fingerprint,
      objectId: fingerprint,
      revision: fingerprint,
      representation: 'text'
    }
    const committed = journal({
      kind: 'commit',
      desktop: true,
      chat: false,
      restricted,
      generation,
      stamp,
      fingerprint,
      capture: { object, selection: { start: 0, end } },
      change: {
        author,
        recordedAt: '2026-01-01T00:00:00Z',
        edit: {
          op: 'save',
          requestId,
          available: true,
          reviewed: true,
          from,
          to,
          source,
          title: 'Evidence',
          relation: 'supplies',
          start: 0,
          end: source.length
        }
      }
    })
    generation = committed.generation
    stamp = committed.stamp
  }
  const page = (request, desktop = false) =>
    worldPage.parse(journal({ kind: 'query', desktop, request: { generation, ...request } }))
  for (const query of ['서울', '台湾', 'ＣＡＦＥ']) {
    const hit = page({ mode: 'search', query }).hits[0]
    assert.equal(hit.from, '서울전자')
    assert.equal(hit.citation.byteEnd, Buffer.byteLength('Café 臺灣'))
  }
  assert.equal(page({ mode: 'paths', from: '서울전자', to: 'Factory' }).hits.length, 2)
  assert.equal(page({ mode: 'ppr', query: '서울전자' }).hits.length, 2)
  const desktop = page({ mode: 'neighborhood' }, true)
  assert.equal(desktop.entityCount, 4)
  assert.equal(page({ mode: 'search', query: 'hidden' }).hits.length, 0)
  const cli = discloseWorldPage(page({ mode: 'neighborhood' }), false)
  assert.equal(cli.entityCount, 3)
  assert.equal(cli.restrictedRefs.length, 1)
  assert.match(cli.hits[0].data, /^<<<UNTRUSTED_WORLD_DATA>>>/)
  assert.doesNotMatch(JSON.stringify(cli), /hidden|Private/)
  assert.doesNotMatch(JSON.stringify(discloseWorldPage(desktop, false)), /hidden|Private/)
}
