import assert from 'node:assert/strict'
import type { JournalOperation } from '../../../src/main/loupist/world/operation.ts'
import { importPreview } from '../../../src/shared/loupist/import.ts'

export function verifyImportPreviews(journal: (operation: JournalOperation) => unknown) {
  const generation = journal({
    kind: 'create'
  })
  assert.equal(generation, 1)
  const preview = (data: object) => {
    const input = { raw: JSON.stringify(data) }
    return importPreview.parse(
      journal({ kind: 'structured', desktop: true, chat: false, generation, input })
    ).batch
  }

  const dimensions = { symbol: 'GOOG', unit: 'USD', currency: 'USD', basis: 'GAAP', scope: 'group' }
  const amount = { ...dimensions, period: '2024-01', Revenue: 42 }
  const tick = { symbol: 'GOOG', timestamp: 0, last: 2 }
  for (const data of [
    { ...dimensions, Revenue: 42, rows: [{ period: '2023' }, { period: '2024' }] },
    { symbol: 'GOOG', last: 2, rows: [{ timestamp: 0 }, { timestamp: 60000 }] },
    { ...tick, open: 1, high: 3, low: 2 },
    { ...tick, open: 1, high: 1, low: 1 },
    { ...tick, volume: -1 },
    { ...tick, timestamp: 8640000000060000 },
    { ...amount, scale: 'trillion' },
    { ...amount, period: '2024-+1' }
  ]) {
    const batch = preview(data)
    assert.equal(batch.chart, null)
    assert.deepEqual(batch.figures, [])
    assert.ok(batch.blocks.length > 0, JSON.stringify(data))
  }
  assert.deepEqual(preview(tick).chart?.bars, [{ timestamp: 0, close: 2 }])
  assert.deepEqual(preview({ ...tick, open: 1 }).chart?.bars, [{ timestamp: 0, open: 1, close: 2 }])
  const french = preview({
    ...dimensions,
    lang: 'fr',
    rows: [
      { period: '2023', "Chiffre d'affaires": 1 },
      { period: '2024', 'Chiffre d’affaires': 2 }
    ]
  })
  assert.deepEqual(
    french.figures.map(({ observation }) => observation.measurement.metric),
    ['revenue', 'revenue']
  )
}
