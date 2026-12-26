import { expect, it } from 'vitest'
import { fence } from '../../shared/loupist/world-disclosure'
import { recallHealth } from '../../shared/loupist/recall-health'
import { excerptBody, mergeWorldHits } from '../../shared/loupist/research-recall-format'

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
it('retains lead, salient middle inflection section, and tail within excerptBody limit', () => {
  const filler =
    'Routine segment commentary covering inventory turnover, regional mix, and normal operating cadence without material changes. '.repeat(
      30
    )
  const sections = [
    '## Overview\nOpening lead thesis describing core operating profile.',
    `## Q1 Log\n${filler}`,
    '## Q2 Key Inflection\nDivested legacy unit for $310M cash and reset margin floor to 16.4%.[^q2]',
    `## Q2 Log\n${filler}`,
    '## Q3 Key Inflection\nSigned binding supply contract worth $195M over three years.[^q3]',
    `## Q3 Log\n${filler}`,
    '## Q4 Update\nLatest cash conversion reached 94% with steady leverage.'
  ]
  const body = sections.join('\n\n')
  expect(body.length).toBeGreaterThan(10000)
  const excerpt = excerptBody(body, 4096, 'margin floor contract')
  expect(excerpt.length).toBeLessThanOrEqual(4096)
  expect(excerpt).toContain('Opening lead thesis')
  expect(excerpt).toContain('$310M')
  expect(excerpt).toContain('16.4%')
  expect(excerpt).toContain('$195M')
  expect(excerpt).toContain('cash conversion reached 94%')
  expect(excerpt).toContain('omitted sections:')
})
