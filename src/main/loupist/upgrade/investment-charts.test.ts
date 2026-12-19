import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import Database from '../../sqlite/sync-database'
import { chartAndRecordTables } from '../storage/table-schema'
import { workerDirectory } from '../worker-directory.test-fixture'
import { convertCharts, importCharts } from './investment-charts'
import { createInvestmentV1 } from './investment.test-fixture'

function stores() {
  const directory = workerDirectory('chart-upgrade-')
  const path = join(directory, 'charts-v1.sqlite')
  const source = new Database(path)
  const target = createInvestmentV1(':memory:')
  onTestFinished(() => {
    source.close()
    target.close()
    rmSync(directory, { recursive: true, force: true })
  })
  for (const sql of Object.values(chartAndRecordTables)) {
    source.exec(sql)
  }
  return { source, target, migrate: () => importCharts(target, path) }
}

it.each(['charts', 'tails', 'citations'])(
  'rejects an unproven chart import over existing %s',
  (table) => {
    const { source, target, migrate } = stores()
    source.exec("INSERT INTO charts VALUES ('scope','old','{}')")
    target.exec(`INSERT INTO ${table}(scope,id,data) VALUES ('scope','new','{}')`)
    expect(migrate).toThrow('Unsupported or damaged database')
    expect(target.prepare("SELECT 1 FROM charts WHERE id='old'").get()).toBeUndefined()
  }
)

it.each(['v1', 'new'])('respects edits and deletions after a %s chart import', (proof) => {
  const { source, target, migrate } = stores()
  source.exec(`INSERT INTO records VALUES
    ('chart_templates','scope',1,x'5b5d'), ('chart_scripts','scope',1,x'7b7d')`)
  if (proof === 'v1') {
    target.exec(`INSERT INTO imports VALUES ('charts','*',
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')`)
  } else {
    migrate()
    expect(target.prepare('SELECT count(*) AS n FROM records').get()).toEqual({ n: 2 })
    target.exec('DELETE FROM records')
  }
  target.exec("INSERT INTO records VALUES ('chart_templates','scope',3,x'5b205d')")
  migrate()
  expect(target.prepare('SELECT family,version FROM records').all()).toEqual([
    { family: 'chart_templates', version: 3 }
  ])
  if (proof === 'new') {
    source.exec("DELETE FROM records WHERE family='chart_scripts'")
    expect(migrate).toThrow('Unsupported or damaged database')
  }
})

it.each([-1, 0.5, null])('rejects tombstone layout revision %s', (layoutRevision) => {
  const db = createInvestmentV1(':memory:')
  onTestFinished(() => db.close())
  db.prepare("INSERT INTO charts VALUES('scope','id',?)").run(
    JSON.stringify({ deleted: true, cursor: 2, revision: 1, layoutRevision })
  )
  expect(() => convertCharts(db)).toThrow('Unsupported or damaged database')
})
