import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { binaryEnvelope, loadKnowledgeAddon } from '../../../src/main/loupist/knowledge-addon.ts'
import { discloseWorldPage } from '../../../src/main/loupist/knowledge/disclosure.ts'
import { worldPage } from '../../../src/shared/loupist/world-query.ts'
import { verifyImportPreviews } from './knowledge-import-smoke.ts'

export async function verifyBinary({ addonPath, addonSha256 }, identity, path) {
  const { dispatch, binary } = await loadKnowledgeAddon(addonPath, addonSha256)
  const session = randomUUID()
  const invoke = (command) => JSON.parse(dispatch(JSON.stringify({ session, command })))
  assert.equal(invoke({ op: 'open', path }).Ok, 1)
  try {
    const word = new Int32Array(new SharedArrayBuffer(4))
    const author = { op: 'author', identity, version: 1, scopeEpoch: '1', configRevision: '1' }
    verifyImportPreviews((operation) => {
      const command = {
        ...author,
        action: 'journal',
        request: { destination: 'd'.repeat(64), view: 'world', operation }
      }
      const reply = JSON.parse(dispatch(JSON.stringify({ session, command }), word))
      assert.ok('Ok' in reply, JSON.stringify(reply))
      return reply.Ok
    })
    verifyWorldQueries((command) => {
      const bytes = binaryEnvelope(
        Buffer.from(JSON.stringify({ session, command: { ...author, ...command } }))
      )
      const reply = JSON.parse(binary(bytes, word))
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
    assert.throws(() => dispatch(payload.toString(), word))
    const framed = (input) => JSON.parse(binary(input, word))
    assert.equal(
      framed(bytes).Ok.pin.selectedDigest,
      createHash('sha256').update('한').digest('hex')
    )
    for (const offset of [4, 10, 43, bytes.length - 1]) {
      const corrupt = Buffer.from(bytes)
      corrupt[offset] ^= 1
      assert.deepEqual(framed(corrupt), { Err: 'invalid' })
    }
    Atomics.store(word, 0, 1)
    assert.deepEqual(framed(bytes), { Err: 'denied' })
  } finally {
    invoke({ op: 'close' })
  }
}

function verifyWorldQueries(invoke, author) {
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
  const page = (request, desktop = false, chat = false) =>
    worldPage.parse(journal({ kind: 'query', desktop, chat, request: { generation, ...request } }))
  for (const query of ['서울', '台湾', 'ＣＡＦＥ']) {
    const hit = page({ mode: 'search', query }).hits[0]
    assert.equal(hit.from, '서울전자')
    assert.equal(hit.citation.byteEnd, Buffer.byteLength('Café 臺灣'))
  }
  assert.equal(page({ mode: 'paths', from: '서울전자', to: 'Factory' }).hits.length, 2)
  assert.equal(page({ mode: 'ppr', query: '서울전자' }).hits.length, 2)
  const desktop = page({ mode: 'neighborhood' }, true)
  assert.equal(desktop.entityCount, 4)
  assert.ok(
    desktop.hits.some((hit) => hit.to === 'Private' && hit.excerpt === 'hidden instruction')
  )
  assert.equal(page({ mode: 'search', query: 'hidden' }).hits.length, 0)
  const cli = discloseWorldPage(page({ mode: 'neighborhood' }), false)
  assert.equal(cli.entityCount, 3)
  assert.equal(cli.restrictedRefs.length, 1)
  assert.match(cli.hits[0].data, /^<<<UNTRUSTED_WORLD_DATA>>>/)
  assert.doesNotMatch(JSON.stringify(cli), /hidden|Private/)
  const chat = discloseWorldPage(page({ mode: 'neighborhood' }, false, true), false)
  assert.equal(chat.entityCount, 3)
  assert.deepEqual(chat.restrictedRefs, [])
  assert.doesNotMatch(JSON.stringify(chat), /hidden|Private/)
}
