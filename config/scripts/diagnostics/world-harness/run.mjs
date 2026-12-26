import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { knowledgeAddonPath } from '../../../../src/shared/loupist/knowledge-addon-path.ts'
import { workerDirectory } from '../../../../src/main/loupist/worker-directory.test-fixture.ts'
import { researchTrial } from './research.mjs'
import challenge from './challenge.json' with { type: 'json' }
import { entities, literals, passages, screen, variants } from './cases.mjs'

const { values } = parseArgs({
  options: {
    prompts: { type: 'boolean' },
    responses: { type: 'string' },
    research: { type: 'string' },
    plan: { type: 'string' }
  }
})
const require = createRequire(import.meta.url)
const addonPath = resolve(
  process.env.LOUPIST_TEST_KNOWLEDGE_ADDON ?? knowledgeAddonPath(process.platform, process.arch)
)
const addon = values.prompts
  ? undefined
  : {
      addonPath,
      addonSha256: createHash('sha256')
        .update(await readFile(addonPath))
        .digest('hex')
    }
const dir = workerDirectory('loupist-eval-')
const runId = (i) => `62a8b67d-0bdd-4828-a842-${String(i).padStart(12, '0')}`
const scores = {}
const misses = {}

function grade(name, id, pass) {
  const metric = (scores[name] ??= { passed: 0, total: 0 })
  metric.total++
  if (pass) {
    metric.passed++
  } else {
    ;(misses[name] ??= []).push(id)
  }
}

// Run the desktop profile worker alongside the harness.
async function bundle() {
  const base = resolve('src/main/loupist')
  const alias = {
    electron: require.resolve('electron'),
    'jsonc-parser': require.resolve('jsonc-parser')
  }
  await build({
    stdin: {
      resolveDir: base,
      contents: `
        export { verifyBinary } from '../../../config/scripts/diagnostics/knowledge-binary-smoke.mjs'
        export { WORLD_LABEL_BYTES } from '../../shared/world-editor'
        export { key } from './contract'
        export { reviewedQuantity } from './lens-wiki/legacy-quantity'
        export { registerProfileKnowledge, closeProfileReceipts } from './receipt-client'
        export { profileStorage, retireStorage } from './storage/client'
        export { builtin } from './knowledge/builtin'
        export { importWorld } from './world/publisher'
        export { importQueue } from './knowledge/ingest'
        export { createWorldProcessor } from './processing/processor'
        export { processingPrompt, proposal } from './processing/contract'
        export { parseProposal } from './world/proposal'
      `
    },
    entryPoints: [join(base, 'storage/loupist-worker-entry.ts')],
    outdir: dir,
    entryNames: '[name]',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    alias,
    external: [...Object.values(alias), '../processing/desktop']
  })
  return require(join(dir, 'stdin.js'))
}

async function profile(api, name, run) {
  const folder = join(dir, name)
  await mkdir(folder)
  const scope = {
    workspace: 'folder:eval',
    host: 'local',
    kind: 'project',
    view: 'world',
    owner: '["project","eval"]',
    viewer: '["eval",null,null,null]',
    sessionId: 'eval'
  }
  const profileId = 'eval'
  const signal = new AbortController().signal
  const client = api.registerProfileKnowledge(folder, {
    profileId,
    ...addon,
    desktopSetup: true,
    current: (resolveSession) => resolveSession(),
    invalidate() {}
  })
  try {
    const ctx = {
      client,
      scope,
      profileId,
      signal,
      check() {},
      identity: {
        actor: 'user',
        epoch: randomUUID(),
        ownerKind: 'project',
        sessionId: scope.sessionId,
        storeWorkspaceId: api.key('knowledge.workspace', scope.workspace, undefined),
        principal: {
          workspaceId: scope.workspace,
          hostId: 'local',
          projectId: 'eval',
          viewerId: 'a'.repeat(64),
          callerKey: 'eval'
        }
      }
    }
    const storage = api.profileStorage(folder)
    const imports = api.importQueue(storage, name, () => {})
    const ingest = (input) =>
      imports.run(
        { selector: 'id:eval', action: 'ingest', input, requestId: randomUUID() },
        false,
        (structured) => api.importWorld(ctx, structured),
        () => true
      )
    const service = api.builtin(
      storage,
      name,
      () => true,
      signal,
      () => {}
    )
    const request = (verb, options = {}, desktop = false) =>
      service.run(
        (_view, fn) => fn(ctx),
        { action: 'world', verb, selector: 'id:eval', requestId: randomUUID(), ...options },
        undefined,
        desktop
      )
    const save = async (fact, desktop = false) => {
      try {
        const receipt = await request('propose', { input: JSON.stringify(fact) }, desktop)
        assert.equal(receipt.status, 'committed')
        return true
      } catch (error) {
        if (
          error.code === 'invalid_argument' &&
          error.data?.writes === 0 &&
          ['invalid_entity', 'identical_endpoints', 'invalid_relationship'].includes(
            error.data.reason
          )
        ) {
          return false
        }
        throw error
      }
    }
    const graph = (options = {}) => request('graph', { limit: 150, ...options }, true)
    assert.equal((await graph()).entityCount, 0)
    const lens = (request, subjects = []) =>
      storage.lens(
        {
          scopeKey: api.key('eval', name),
          actor: 'agent',
          direct: true,
          request,
          world: [subjects]
        },
        () => true,
        signal
      )
    return await run({ ctx, save, graph, lens, ingest, reviewedQuantity: api.reviewedQuantity })
  } finally {
    await api.retireStorage(folder)
    await api.closeProfileReceipts(folder)
  }
}

function fact(from, to, relation = 'reports', source = `${from} ${relation} ${to}.`) {
  return { title: 'Synthetic brief', source, start: 0, end: source.length, from, relation, to }
}

async function history({ save, graph }) {
  for (const [i, label] of screen.entries()) {
    assert.ok(await save(fact(`Issuer ${i % 13}`, label), true))
  }
  const page = await graph()
  const labels = page.nodes.map((n) => n.label)
  for (const label of screen) {
    grade('no literal nodes', label, !labels.includes(label))
    const hit = page.hits.find((h) => h.to === label)
    grade(
      'cited text retained',
      label,
      hit?.excerpt.endsWith(`${label}.`) &&
        hit.citation.byteEnd === Buffer.byteLength(hit.excerpt) &&
        hit.citation.revisionId === hit.revisionId
    )
  }
  const search = await graph({ mode: 'search', query: '54773원' })
  grade(
    'literal search',
    '54773원',
    search.hits.some((h) => h.to === '54773원' && h.toId === null)
  )
  for (let i = 0; i < 13; i++) {
    grade('subjects', i, labels.includes(`Issuer ${i}`))
  }
  grade(
    'clean topology',
    'screen',
    page.entityCount === 13 && !page.edges.length && page.hits.every((h) => h.toId === null)
  )
}

async function nativeLabels({ save, graph }) {
  const amounts = new Set([...literals, ...challenge.literals, ...variants])
  const labels = new Set([...entities, ...challenge.entities])
  for (const label of [...amounts, ...labels]) {
    assert.ok(await save(fact('Anchor', label), true))
  }
  let page = await graph()
  const hits = [...page.hits]
  while (page.cursor !== null) {
    page = await graph({ cursor: page.cursor, generation: page.generation })
    hits.push(...page.hits)
  }
  assert.equal(hits.length, amounts.size + labels.size)
  for (const hit of hits) {
    grade(
      amounts.has(hit.to) ? 'native literals' : 'native entities',
      hit.to,
      Boolean(hit.toId) === labels.has(hit.to)
    )
  }
}

async function replay(api, { ctx, save }) {
  const route = { provider: 'fixture', model: 'replay' }
  let respond
  const processor = api.createWorldProcessor(
    async () => ({
      choices: [route],
      stamp: 'b'.repeat(64),
      async execute({ prompt, beforeSend }) {
        await beforeSend()
        const id = /"runId":"([a-f0-9-]+)"/.exec(prompt)[1]
        return respond(id)
      }
    }),
    () => ctx.signal
  )
  const { revision } = await processor.configure(ctx, route, (await processor.state(ctx)).revision)
  const run = ({ source, start, end }, reply) => {
    respond = reply
    return processor.run(
      ctx,
      { source, start, end, requestId: randomUUID(), revision },
      api.parseProposal
    )
  }
  const control = fact('Cobalt', 'Amber')
  for (const [kind, corrupt] of [
    ['wrong run', (s, id) => s.replace(id, runId(0))],
    ['duplicate field', (s) => s.replace('"to":', '"to":"Azure","to":')],
    ['extra field', (s) => s.replace('"to":', '"price":12,"to":')],
    [
      'invalid label',
      (s) => s.replace('Amber', '円'.repeat(Math.floor(api.WORLD_LABEL_BYTES / 3) + 1))
    ]
  ]) {
    const result = await run(control, (id) =>
      corrupt(
        JSON.stringify({
          type: 'loupist.result',
          version: 1,
          runId: id,
          result: { from: 'Cobalt', relation: 'reports', to: 'Amber' }
        }),
        id
      )
    )
    grade('malformed responses', kind, result.state.status === 'failed' && !result.draft)
  }
  if (values.responses) {
    const lines = (await readFile(values.responses, 'utf8')).trim().split(/\r?\n/)
    assert.equal(lines.length, passages.length)
    for (const [i, [source, from, to]] of passages.entries()) {
      const expected = (r) =>
        from ? [from].flat().includes(r?.from) && [to].flat().includes(r?.to) : r === null
      let raw
      let parsed
      try {
        raw = JSON.parse(lines[i]).result
        parsed = api.proposal(runId(i), lines[i])
      } catch {
        // A malformed envelope must fail even on an abstention case.
      }
      grade('prompt endpoints', i, expected(raw))
      grade('after parser', i, expected(parsed))
      const result = await run({ source, start: 0, end: source.length }, (id) =>
        lines[i].replace(runId(i), id)
      )
      grade(
        'after grounding',
        i,
        expected(result.state.status === 'no_evidence' ? null : result.draft)
      )
    }
  }
  const extract = async ({ from, relation, to, ...passage }) => {
    const response = { from, relation, to }
    const result = await run(passage, (id) =>
      JSON.stringify({ type: 'loupist.result', version: 1, runId: id, result: response })
    )
    assert.ok(['completed', 'no_evidence'].includes(result.state.status), result.state.status)
    assert.equal(Boolean(result.draft), result.state.status === 'completed')
    if (result.draft) {
      assert.deepEqual(result.draft, response)
    }
    return result.state.status
  }
  for (const { group, labels, valid } of [
    { group: 'literal', labels: literals, valid: false },
    { group: 'entity', labels: entities, valid: true },
    { group: 'variant literals', labels: variants, valid: false },
    { group: 'challenge literals', labels: challenge.literals, valid: false },
    { group: 'challenge entities', labels: challenge.entities, valid: true }
  ]) {
    for (const name of labels) {
      for (const side of ['from', 'to']) {
        const f = side === 'from' ? fact(name, 'Cobalt') : fact('Cobalt', name)
        const id = `${side} ${name}`
        grade(`propose ${group}`, id, (await save(f)) === valid)
        grade(`extract ${group}`, id, (await extract(f)) === (valid ? 'completed' : 'no_evidence'))
      }
    }
  }
  for (const f of [fact('Cobalt', 'COBALT'), fact('Cobalt', 'Amber', '42%')]) {
    grade('propose noise', f.relation, !(await save(f)))
    grade('extract noise', f.relation, (await extract(f)) === 'no_evidence')
  }
  for (const f of [
    { ...fact('Cobalt', 'Azure', 'supplies', 'Cobalt supplies Amber. Azure'), end: 22 },
    fact('Cobalt', 'USD', 'supplies', 'Cobalt supplies USDT.'),
    fact('Cobalt', 'Zinc', 'supplies', 'Cobalt supplies Amber.')
  ]) {
    grade('extract grounding', f.to, (await extract(f)) === 'no_evidence')
  }
}

async function quantities({ save, lens, graph, ingest, reviewedQuantity }) {
  const id = 'note/quantities'
  await lens({
    action: 'page.create',
    input: { id, kind: 'note', title: 'Yields', body: 'Synthetic measurements' }
  })
  for (const [subject, amount, unit, support, counter, state] of [
    ['해솔', '2.300', '%', '>2', '<1', 'supported'],
    ['Cedar', '-0.12', 'USD', '>0', '<0', 'contradicted'],
    ['Faro', '9007199254740992.1', 'EUR', '>9007199254740992.2', '<0', 'unmet']
  ]) {
    const source = `🌱 ${subject} yield: ${amount} ${unit}`
    const start = source.indexOf(amount)
    const end = start + amount.length
    grade('legacy signed reading', subject, reviewedQuantity(source, start, end, unit))
    grade('legacy wrong unit', subject, !reviewedQuantity(source, start, end, 'kg'))
    grade('world literal', subject, !(await save(fact(subject, amount + unit, 'reports', source))))
    const entity = { key: subject, name: subject }
    const dimension = { metric: 'yield', unit, periodSelector: { mode: 'exact', period: '2024' } }
    const world = [
      {
        localWorldId: subject,
        ref: entity,
        observations: [
          {
            value: amount,
            period: '2024',
            observedAt: '2025-01-01T00:00:00Z',
            dimension,
            contested: false,
            restricted: false,
            sourceTitle: 'Brief',
            excerpt: source
          }
        ]
      }
    ]
    for (const [role, condition, expected] of [
      ['support', support, 'supported'],
      ['counter', counter, 'contradicted']
    ]) {
      const input = {
        id: `${role}-${unit === '%' ? 'percent' : unit}`,
        label: subject,
        target: { kind: 'metric', entity, dimension },
        triggerWhen: { op: condition[0], decimal: condition.slice(1) }
      }
      const { reading } = await lens({ action: 'check.upsert', id, input }, world)
      grade('lens outcome', subject, reading.state === (state === expected ? 'triggered' : 'ok'))
      const wrong = { ...dimension, unit: 'kg' }
      const [row] = await lens(
        { action: 'compare', id, input: { peers: [entity], dimensions: [wrong] } },
        world
      )
      grade('lens wrong unit', subject, row.cells[0].source === 'unbound')
    }
  }
  for (const raw of [
    'symbol,period,metric,unit,currency,basis,scope,lang,scale,value\n005930,2024-Q1,매출액,통화,KRW,reported,group,ko,억,7.010',
    'instrument,symbol,date,metric,value,unit,currency,scope,basis\ncrypto,BTC,2025-01-01,market_cap,42,USDT,USDT,network,reported'
  ]) {
    const result = await ingest(raw)
    assert.equal(result.saved, 1)
    const hit = (await graph()).hits.find((h) => h.revisionId === result.revisionIds[0])
    grade(
      'typed ingestion',
      raw,
      !!hit?.observation?.complete &&
        hit.toId === null &&
        hit.citation.cell &&
        raw.includes(hit.excerpt)
    )
  }
  const typed = await ingest(
    'instrument,symbol,date,metric,value,unit,currency,scope,basis\nequity,600519,2025-01-01,market_cap,420,CNY,CNY,group,reported'
  )
  assert.equal(typed.saved, 1)
  assert.ok(await save(fact('Maple ETF', '600519', 'holds'), true))
  const { hits } = await graph()
  const instrument = hits.find((h) => h.revisionId === typed.revisionIds[0])
  grade(
    'typed ticker link',
    '600519',
    instrument?.fromId && hits.some((h) => h.to === '600519' && h.toId === instrument.fromId)
  )
}

// Replay only known data operations. Never execute a model-generated shell command.
async function agentPlan({ save, graph, ingest, lens }) {
  const writes = JSON.parse(await readFile(values.plan, 'utf8'))
  for (const [i, { command, input }] of writes.entries()) {
    let committed = false
    if (command === 'loupist knowledge ingest --stdin --json') {
      committed = (await ingest(input)).saved === 1
    } else if (command === 'loupist world propose --stdin --json') {
      committed = await save(input)
    } else if (command === 'loupist lens page create --stdin --json') {
      committed = (await lens({ action: 'page.create', input })).status === 'saved'
    } else {
      const check = /^loupist lens check upsert ([a-z]+\/[a-z0-9-]+) --stdin --json$/.exec(command)
      if (check) {
        committed = !!(await lens({ action: 'check.upsert', id: check[1], input })).check
      }
    }
    grade('agent writes', i, committed)
  }
  const { hits, nodes, edges } = await graph()
  const checks = await lens({ action: 'check.list' })
  grade(
    'agent results',
    'supplier',
    hits.some((h) => h.from === '나래전자' && h.to === '별빛반도체' && h.excerpt.includes('센서'))
  )
  grade(
    'agent results',
    'fund',
    hits.some(
      (h) =>
        ['Ciel', 'Le fonds Ciel'].includes(h.from) &&
        h.to === 'Rive 40' &&
        h.excerpt.includes('réplique')
    )
  )
  grade(
    'agent results',
    'source row',
    hits.some((h) => h.observation?.measurement.metric === 'revenue' && h.excerpt.includes('7.010'))
  )
  grade('agent results', 'topology', nodes.length === 5 && edges.length === 2 && hits.length === 3)
  grade(
    'agent results',
    'lens',
    checks.length === 2 &&
      checks.some(
        ({ triggerWhen: { op, decimal } }) => ['>', 'gt'].includes(op) && decimal === '15'
      ) &&
      checks.some(({ triggerWhen: { op, decimal } }) => ['<', 'lt'].includes(op) && decimal === '8')
  )
}

// The desktop workers unref their threads between calls.
const keepAlive = setInterval(() => {}, 60000)
try {
  const api = await bundle()
  if (values.prompts) {
    passages.forEach(([text], i) => console.log(`${api.processingPrompt(runId(i), text)}\n`))
  } else {
    const identity = await profile(api, 'binary', ({ ctx }) => ctx.identity)
    await api.verifyBinary(addon, identity, join(dir, 'binary', 'loupist', 'knowledge-v1.sqlite'))
    if (values.plan) {
      await profile(api, 'plan', agentPlan)
    }
    if (values.research) {
      const plans = JSON.parse(await readFile(values.research, 'utf8'))
      assert.equal(plans.length, 3)
      for (const [i, plan] of plans.entries()) {
        await profile(api, `research-${i}`, (p) => researchTrial(p, grade, plan, i))
      }
    }
    await profile(api, 'history', history)
    await profile(api, 'replay', (p) => replay(api, p))
    await profile(api, 'quantities', quantities)
    await profile(api, 'labels', nativeLabels)
    const executed = Object.values(scores).reduce((sum, score) => sum + score.total, 0)
    const native = {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      abi: process.versions.modules,
      napi: process.versions.napi,
      ...addon
    }
    console.log(JSON.stringify({ native, executed, scores, misses }, null, 2))
    for (const group of ['native literals', 'native entities', 'lens outcome']) {
      assert.ok(scores[group]?.total > 0, `No checks executed for ${group}`)
    }
    if (Object.keys(misses).length) {
      process.exitCode = 1
    }
  }
} finally {
  clearInterval(keepAlive)
  await rm(dir, { recursive: true, force: true })
}
