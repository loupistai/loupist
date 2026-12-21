import formats from '../../../shared/loupist/upgrade/formats.json'
import type Database from '../../sqlite/sync-database'
import { ledgerSchema } from '../portfolio/ledger'
import { chartAndRecordTables, citationViews } from './table-schema'
import { checkFormat } from '../sqlite-format'

export const investmentId = 0x4c505354
export const investmentV1 = {
  ...chartAndRecordTables,
  imports:
    'CREATE TABLE imports(family TEXT, scope TEXT, digest TEXT NOT NULL, PRIMARY KEY(family,scope)) STRICT',
  ...ledgerSchema
}
export const investmentSchema = {
  ...investmentV1,
  citation_views: citationViews,
  processing_settings: `CREATE TABLE processing_settings(
    owner TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>0),
    mode TEXT NOT NULL CHECK(mode IN ('unset','chat','model')), route TEXT,
    configuration TEXT, stamp TEXT, backgroundGrant INTEGER NOT NULL CHECK(backgroundGrant IN (0,1)),
    latest TEXT, codec INTEGER NOT NULL CHECK(codec=3), digest TEXT NOT NULL,
    CHECK((mode='model' AND route IS NOT NULL AND configuration IS NOT NULL AND stamp IS NOT NULL)
       OR (mode!='model' AND route IS NULL AND configuration IS NULL AND stamp IS NULL AND backgroundGrant=0))
  ) STRICT`,
  processing_receipts: `CREATE TABLE processing_receipts(
    owner TEXT NOT NULL, run TEXT NOT NULL, request TEXT NOT NULL, body TEXT NOT NULL,
    digest TEXT NOT NULL, PRIMARY KEY(owner,run), UNIQUE(owner,request),
    FOREIGN KEY(owner) REFERENCES processing_settings(owner) DEFERRABLE INITIALLY DEFERRED
  ) STRICT`,
  processing_keys: `CREATE TABLE processing_keys(
    scope TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('run','request')),
    value TEXT NOT NULL
  ) STRICT`
}
export function recordInvestmentFormat(db: Database) {
  db.prepare("INSERT INTO imports VALUES ('investment','*',?)").run(
    `investment-v${formats.investment}`
  )
}
export function verifyInvestmentFormat(db: Database, version = formats.investment) {
  checkFormat(
    db.prepare("SELECT digest FROM imports WHERE family='investment' AND scope='*'").get()
      ?.digest === `investment-v${version}`
  )
}
