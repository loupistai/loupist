import { expect, it } from 'vitest'
import { fence } from '../../shared/loupist/world-disclosure'
import { mergeWorldHits } from './research-recall-format'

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
