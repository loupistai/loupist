import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

const db = new DatabaseSync(':memory:')
db.exec('PRAGMA trusted_schema=OFF')
const layouts = []
for (let version = 1; version <= 7; version++) {
  const sql = readFileSync(new URL(`migrations/000${version}.sql`, import.meta.url), 'utf8')
  db.exec(sql.replaceAll('\r\n', '\n'))
  const rows = db
    .prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
    .all()
    .map(Object.values)
  const digest = createHash('sha256')
    .update(JSON.stringify(['aie.knowledge.v1', 'schema', rows]))
    .digest('hex')
  layouts.push({ version, count: rows.length, digest })
}
db.close()
const file = new URL('schema-manifest.json', import.meta.url)
const bytes = `${JSON.stringify(layouts, null, 2)}\n`
if (process.argv.includes('--write')) {
  writeFileSync(file, bytes)
} else if (readFileSync(file, 'utf8') !== bytes) {
  throw new Error('Schema manifest mismatch')
}
