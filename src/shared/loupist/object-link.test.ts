import { expect, it } from 'vitest'
import { chartLink, parseLoupistObjectLink } from './object-link'

it('round-trips an opaque chart ID without interpreting its characters as routing fields', () => {
  const id = '주가 (A/B) %2F?#'
  const revision = 'cf333095-a978-486d-a2f0-63e3de61cebf'
  const link = chartLink(id, revision)
  expect(link).toBe(
    'loupist:chart/%EC%A3%BC%EA%B0%80%20%28A%2FB%29%20%252F%3F%23/cf333095-a978-486d-a2f0-63e3de61cebf'
  )
  expect(parseLoupistObjectLink(link!)).toEqual({ kind: 'chart', id, revision })
})

it('keeps wiki page destinations distinct from legacy Lens selection IDs', () => {
  expect(parseLoupistObjectLink('loupist:lens/entity/aster-1')).toEqual({
    kind: 'lens',
    pageId: 'entity/aster-1'
  })
  expect(parseLoupistObjectLink('loupist:lens/entity/../note')).toBeNull()
  expect(parseLoupistObjectLink('loupist:lens/entity/%2E%2E')).toBeNull()
  expect(parseLoupistObjectLink('loupist:lens/page/archive')).toBeNull()
})

it('does not accept command, upload or scope overrides from a transcript', () => {
  for (const path of [
    'programs/start',
    'mcp/add',
    'mcp/enter-key',
    'portfolio/live/delete',
    'chart/LUMA/pending-import',
    'chart/%00',
    'chart/%ZZ',
    'world?workspace=other',
    '//user@other/portfolio',
    'lens/#action',
    'chart/%E2%80%AE'
  ]) {
    expect(parseLoupistObjectLink(`loupist:${path}`)).toBeNull()
  }
})
