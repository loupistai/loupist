const { createHash, randomUUID } = require('node:crypto')
const {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync
} = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { gunzipSync } = require('node:zlib')

const root = resolve(__dirname, '../../..')
const data = join(root, 'crates/loupist-knowledge/data')
const filename = 'global_issuers.v2.sqlite'
const resource = { from: `.cache/knowledge/${filename}`, to: `loupist/${filename}` }
const output = join(root, resource.from)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const digest = (file) => sha(readFileSync(file))
const { issuerKey, strongTerm } = require('../../../src/main/loupist/asset-cache/issuer-keys.ts')

function generate(path, version) {
  const { DatabaseSync } = require('node:sqlite')
  const bytes = readFileSync(join(data, 'global_issuers.v2.json.gz'))
  if (sha(bytes) !== version) {
    throw new Error('Invalid issuer source digest')
  }
  const blocked = new Set([...JSON.parse(readFileSync(join(data, 'group-names.json'))), 'sol'])
  const rows = JSON.parse(gunzipSync(bytes))
  const terms = new Map()
  for (const row of rows) {
    const [id, lei, names, listings] = row
    for (const value of [
      id,
      lei,
      ...names,
      ...listings.flatMap(([mic, t]) => [t, `${mic}:${t}`])
    ]) {
      const term = issuerKey(value)
      if (term && !blocked.has(term)) {
        terms.set(term, terms.has(term) && terms.get(term) !== row ? null : row)
      }
    }
  }
  const db = new DatabaseSync(path)
  try {
    db.exec(`BEGIN;
      CREATE TABLE issuers (id INTEGER PRIMARY KEY, entry TEXT NOT NULL) STRICT;
      CREATE TABLE terms (term TEXT PRIMARY KEY, id INTEGER NOT NULL) STRICT, WITHOUT ROWID;
      CREATE TABLE source (digest TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;`)
    db.prepare('INSERT INTO source VALUES (?)').run(version)
    const insert = db.prepare('INSERT INTO issuers VALUES (?,?)')
    const index = db.prepare('INSERT INTO terms VALUES (?,?)')
    const ids = new Map()
    for (const [i, row] of rows.entries()) {
      if (terms.get(issuerKey(row[0])) !== row) {
        throw new Error('Issuer ID is not unique')
      }
      ids.set(row, i)
      const names = [...row[2], row[1], ...row[3].map(([, ticker]) => ticker)].filter((value) => {
        const term = issuerKey(value)
        return terms.get(term) === row && strongTerm(row, term)
      })
      insert.run(i, JSON.stringify({ row, names }))
    }
    for (const [term, row] of terms) {
      if (row) {
        index.run(term, ids.get(row))
      }
    }
    db.exec('COMMIT; VACUUM')
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      throw new Error('Invalid issuer index')
    }
  } finally {
    db.close()
  }
}

function buildIssuerIndex(verify = false) {
  const version = JSON.parse(readFileSync(join(data, 'issuer-sources.json'))).digest
  const scratch = `${output}.${randomUUID()}`
  mkdirSync(dirname(output), { recursive: true })
  try {
    generate(scratch, version)
    const hash = digest(scratch)
    if (!existsSync(output) || !lstatSync(output).isFile() || digest(output) !== hash) {
      if (verify) {
        throw new Error('Missing or stale issuer index. Run pnpm generate:issuer-index')
      }
      renameSync(scratch, output)
    }
    return hash
  } finally {
    rmSync(scratch, { force: true })
  }
}

function verifyIssuerResource(resources) {
  const path = join(resources, resource.to)
  if (!lstatSync(path).isFile() || digest(path) !== buildIssuerIndex(true)) {
    throw new Error('Packaged issuer index mismatch')
  }
}

function stageIssuerIndex(dir) {
  const hash = buildIssuerIndex()
  copyFileSync(output, join(dir, filename), constants.COPYFILE_EXCL)
  return hash
}

if (require.main === module) {
  console.log(filename, buildIssuerIndex(process.argv.includes('--verify')))
}

module.exports = { buildIssuerIndex, resource, verifyIssuerResource, stageIssuerIndex }
