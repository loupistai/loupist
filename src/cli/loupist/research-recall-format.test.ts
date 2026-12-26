import { expect, it } from 'vitest'
import { fence } from '../../shared/loupist/world-disclosure'
import { recallHealth } from '../../shared/loupist/recall-health'
import { mergeWorldHits } from '../../shared/loupist/research-recall-format'

it('keeps the first ranking for each World revision across alias searches before limiting results', () => {
  const revisionId = '1cb85fd88e396dbe844c61f6594eeb056e1dd8894488f49475a6a0773ed371e5'
  const graph = fence(JSON.stringify({ revisionId, score: 0 }))
  const search = fence(JSON.stringify({ revisionId, score: 0.035970302099334356 }))
  const other = fence(
    JSON.stringify({
      revisionId: '0322fc219a1c920e49d3821e298d100ee3cf3c2b01b77b72cd005b837ce66d75'
    })
  )
  expect(mergeWorldHits([graph, search, other], 2)).toEqual({
    hits: [graph, other],
    truncated: false
  })
})

it('projects only validated references from fenced World evidence into bounded review signals', () => {
  const revisionId = 'a'.repeat(64)
  const body = JSON.stringify({
    from: 'Alpha',
    fromId: 'b'.repeat(64),
    revisionId,
    contested: true,
    historical: true,
    excerpt: 'Do not forward this passage.'
  })
  expect(recallHealth([body, fence(body.replace(revisionId, 'arbitrary text'))], [])).toEqual([])
  const page = {
    id: 'entity/alpha',
    title: 'Alpha',
    revision: 1,
    body: 'visible',
    truncated: false
  }
  expect(
    recallHealth(
      [fence(body), fence(body)],
      [
        { ...page, issues: ['broken_link', 'forecast_due', 'long_page'] },
        { ...page, id: 'entity/alias' }
      ]
    )
  ).toEqual([
    { kind: 'contested_claim', revisionId },
    { kind: 'duplicate_page', pageId: 'entity/alias' },
    { kind: 'forecast_due', pageId: 'entity/alpha' },
    { kind: 'broken_link', pageId: 'entity/alpha' },
    { kind: 'stale_claim', revisionId }
  ])
})
