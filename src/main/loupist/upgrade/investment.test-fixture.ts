import Database from '../../sqlite/sync-database'
import { investmentV1 } from '../storage/investment-schema'

export function createInvestmentV1(path: string) {
  const db = new Database(path)
  db.exec('PRAGMA application_id=0x4c505354; PRAGMA user_version=1')
  for (const sql of Object.values(investmentV1)) {
    db.exec(sql)
  }
  return db
}
