import { describe, expect, it } from 'vitest'
import { articleFacts, prepareArticle } from './article'
import { articleCandidates, proposal } from './contract'

describe('World extraction envelope', () => {
  it('rejects an ambiguous proposal even when JSON parsing leaves a valid triple', () => {
    const run = '62a8b67d-0bdd-4828-a842-9308a0494095'
    const prefix = `{"type":"loupist.result","version":1,"runId":"${run}","result":{`
    const fields = '"from":"A: \\"West\\"","relation":"supplies","to":"B"}}'
    expect(proposal(run, prefix + fields)).toEqual({
      from: 'A: "West"',
      relation: 'supplies',
      to: 'B'
    })
    expect(() => proposal(run, `${prefix}"\\u0066rom":"different",${fields}`)).toThrow()
    const empty = JSON.stringify({ type: 'loupist.result', version: 1, runId: run, result: null })
    expect(proposal(run, empty)).toBeNull()
    expect(() => proposal('other', empty)).toThrow()
    expect(() => proposal('other', prefix + fields)).toThrow()
  })

  it('isolates malformed model rows without accepting duplicate keys or ambiguous boundaries', () => {
    const fields = '"from":"Aster","relation":"supplies","to":"Beryl, Inc."'
    const body = `{"result":[{"sentence":+1,${fields}},{"sentence":2,"\\u0066rom":"Other",${fields}},{"sentence":3,${fields}}]}`
    expect(articleCandidates(body)).toEqual([
      { sentence: 3, from: 'Aster', relation: 'supplies', to: 'Beryl, Inc.' }
    ])
    expect(() => articleCandidates(body.replace(']}', '],"result":[]}'))).toThrow('invalid')
  })

  it('distinguishes May dates from uncertainty in the same passage', () => {
    const article = prepareArticle({
      action: 'world',
      verb: 'extract',
      selector: 'id:fixture',
      requestId: 'article',
      input:
        'Aster acquired Beryl on May 3. Aster may acquire Beryl on May 4. In May, Aster did not acquire Beryl. Aster may 1) acquire Beryl or 2) sell its stake.'
    })
    const edge = { from: 'Aster', relation: 'acquire', to: 'Beryl' }
    const result = [
      { ...edge, sentence: 1, relation: 'acquired' },
      { ...edge, sentence: 2 },
      { ...edge, sentence: 3 },
      { ...edge, sentence: 4 }
    ]
    expect(articleFacts(JSON.stringify({ result }), article)).toMatchObject([
      { from: 'Aster', relation: 'acquired', to: 'Beryl', source: 'Aster acquired Beryl on May 3.' }
    ])
  })

  it('pins a relationship to its own clause, speaker and future status', () => {
    const source = prepareArticle({
      action: 'world',
      verb: 'extract',
      selector: 'id:fixture',
      requestId: 'article',
      input:
        'We supply Aster. Cedar buys Beryl. Aster supplies Beryl, and Cedar acquires Delta. Aster will acquire Beryl. Aster supplies Beryl, which says Cedar did not acquire Delta. Aster supplies Beryl and Cedar acquires Delta. Aster supplies Beryl, which did not acquire Cedar. Aster supplies Beryl, which says Cedar may acquire Delta.'
    })
    const candidate = { sentence: 3, from: 'Aster', relation: 'acquires', to: 'Beryl' }
    const result = [
      { sentence: 1, from: 'Cedar', relation: 'supply', to: 'Aster' },
      candidate,
      { ...candidate, to: 'Delta' },
      { ...candidate, sentence: 4, relation: 'acquire' },
      { sentence: 5, from: 'Cedar', relation: 'acquire', to: 'Delta' },
      { sentence: 5, from: 'Aster', relation: 'supplies', to: 'Cedar' },
      { sentence: 6, from: 'Aster', relation: 'supplies', to: 'Delta' },
      { sentence: 7, from: 'Aster', relation: 'supplies', to: 'Cedar' },
      { sentence: 8, from: 'Cedar', relation: 'acquire', to: 'Delta' }
    ]
    expect(articleFacts(JSON.stringify({ result }), source)).toMatchObject([
      { from: 'Aster', relation: 'will acquire', to: 'Beryl', source: 'Aster will acquire Beryl.' }
    ])
  })
})

it('keeps distinct overlapping names in an asserted clause without borrowing uncertain claims', () => {
  const article = prepareArticle({
    action: 'world',
    verb: 'extract',
    selector: 'id:fixture',
    requestId: 'a',
    input:
      'Aster supplies Aster Labs, but Cedar may acquire Delta. Aster Labs supplies Aster. Aster Labs supplies Cedar.'
  })
  const result = [
    { sentence: 1, from: 'Aster', to: 'Aster Labs', relation: 'supplies' },
    { sentence: 1, from: 'Cedar', to: 'Delta', relation: 'acquire' },
    { sentence: 2, from: 'Aster Labs', to: 'Aster', relation: 'supplies' },
    { sentence: 3, from: 'Aster Labs', to: 'Aster', relation: 'supplies' }
  ]
  expect(articleFacts(JSON.stringify({ result }), article)).toMatchObject([
    { from: 'Aster', to: 'Aster Labs' },
    { from: 'Aster Labs', to: 'Aster' }
  ])
})

it('rejects unconfirmed or speculative claims across EN/KO/JA/ZH/DE/FR while keeping confirmed facts', () => {
  const input = [
    'Aster acquired Beryl.',
    'Aster reportedly explored acquiring Cedar, unconfirmed.',
    '한빛반도체는 미확인 상태인 동남아 합작법인 설립을 검토 중이다.',
    '白嶺半導体は未確認の欧州補助金を申請予定と検討中である。',
    '星辰微电子尚未确认是否会扩产碳化硅晶圆产线。',
    'Rheinwerk könnte möglicherweise ein Werk veräußern; unbestätigt.',
    'Lumiere serait en discussion pour un contrat non confirmé.'
  ].join(' ')
  const article = prepareArticle({
    action: 'world',
    verb: 'extract',
    selector: 'id:fixture',
    requestId: 'ml-uncertain',
    input
  })
  const result = [
    { sentence: 1, from: 'Aster', relation: 'acquired', to: 'Beryl' },
    { sentence: 2, from: 'Aster', relation: 'acquiring', to: 'Cedar' },
    { sentence: 3, from: '한빛반도체', relation: '합작법인', to: '동남아' },
    { sentence: 4, from: '白嶺半導体', relation: '補助金', to: '欧州' },
    { sentence: 5, from: '星辰微电子', relation: '扩产', to: '碳化硅晶圆' },
    { sentence: 6, from: 'Rheinwerk', relation: 'veräußern', to: 'Werk' },
    { sentence: 7, from: 'Lumiere', relation: 'contrat', to: 'discussion' }
  ]
  expect(articleFacts(JSON.stringify({ result }), article)).toMatchObject([
    { from: 'Aster', relation: 'acquired', to: 'Beryl' }
  ])
})
