export const chartAndRecordTables = {
  charts: 'CREATE TABLE charts(scope TEXT, id TEXT, data TEXT, PRIMARY KEY(scope,id))',
  tails: 'CREATE TABLE tails(scope TEXT, id TEXT, data TEXT, PRIMARY KEY(scope,id))',
  citations:
    'CREATE TABLE citations(scope TEXT, id TEXT, revision TEXT, data TEXT, PRIMARY KEY(scope,id,revision))',
  records:
    'CREATE TABLE records(family TEXT, scope TEXT, version INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(family,scope)) STRICT',
  changes:
    'CREATE TABLE changes(cursor INTEGER PRIMARY KEY, family TEXT, scope TEXT, version INTEGER NOT NULL) STRICT'
}

export const citationViews = `CREATE TABLE citation_views(
  scope TEXT, id TEXT, revision TEXT, data TEXT NOT NULL, PRIMARY KEY(scope,id,revision),
  FOREIGN KEY(scope,id,revision) REFERENCES citations(scope,id,revision) ON UPDATE CASCADE
) STRICT`
