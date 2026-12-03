import type { ProjectDatabase, Row } from '../database'
import { ident, SqlError, toSql } from '../sql'

// ── Shared plumbing for template handlers ──
// Handlers run inside the project's database, synchronously, inside one transaction (see `dispatch`).

/** Same format as the column default, so seeded and live rows sort together. */
export const CREATED_AT = `created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

export const uuid = () => crypto.randomUUID()

export function all(db: ProjectDatabase, sql: string, params: unknown[] = []): Row[] {
  return db.engine.exec(sql, params.map(toSql)).rows
}

export function first(db: ProjectDatabase, sql: string, params: unknown[] = []): Row | undefined {
  return all(db, sql, params)[0]
}

export function insert(db: ProjectDatabase, table: string, values: Record<string, unknown>): string {
  const row = { id: uuid(), ...values }
  const keys = Object.keys(row)
  all(db, `INSERT INTO ${ident(table)} (${keys.map(ident).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, Object.values(row))
  return row.id as string
}

export function update(db: ProjectDatabase, table: string, id: string, values: Record<string, unknown>) {
  const keys = Object.keys(values)
  if (!keys.length) return
  all(db, `UPDATE ${ident(table)} SET ${keys.map((k) => `${ident(k)}=?`).join(',')} WHERE id=?`, [...Object.values(values), id])
}

/** Labels and select options, the part of the schema SQLite cannot hold. */
export function describeTables(db: ProjectDatabase, meta: [table: string, label: string, options?: Record<string, string[]>][]) {
  for (const [table, label, options = {}] of meta) {
    all(db, `INSERT OR REPLACE INTO _lovbase_meta(table_name,column_name,label,options) VALUES(?,'',?,NULL)`, [table, label])
    for (const [column, values] of Object.entries(options))
      all(db, `INSERT OR REPLACE INTO _lovbase_meta(table_name,column_name,label,options) VALUES(?,?,NULL,?)`, [table, column, JSON.stringify(values)])
  }
}

const REQUESTS_DDL = `CREATE TABLE IF NOT EXISTS _lovbase_requests (
  request_id TEXT PRIMARY KEY,
  template TEXT NOT NULL,
  input TEXT NOT NULL,
  result TEXT NOT NULL,
  ${CREATED_AT}
)`

/**
 * Runs a command once per request id. A replay with the same input returns the first result; a
 * different input under the same id is a conflict. Called inside the command's transaction.
 */
export function once<T>(db: ProjectDatabase, template: string, requestId: string, input: unknown, run: () => T): T {
  db.engine.exec(REQUESTS_DDL)
  const json = JSON.stringify(input)
  const prior = first(db, 'SELECT template,input,result FROM _lovbase_requests WHERE request_id=?', [requestId])
  if (prior) {
    if (prior.template !== template || prior.input !== json) throw new SqlError('request_conflict', 400)
    return JSON.parse(String(prior.result)) as T
  }
  const result = run()
  all(db, 'INSERT INTO _lovbase_requests(request_id,template,input,result) VALUES(?,?,?,?)', [requestId, template, json, JSON.stringify(result)])
  return result
}

/** Every table, newest first, as the template UI expects. Booleans come back as booleans. */
export function readTables<T extends string>(db: ProjectDatabase, tables: readonly T[], decode: (row: Row) => Record<string, unknown>) {
  const out = {} as Record<T, Record<string, unknown>[]>
  for (const table of tables) {
    const rows = all(db, `SELECT * FROM ${ident(table)} ORDER BY created_at DESC, id LIMIT 10001`)
    if (rows.length > 10000) throw new SqlError('dataset_too_large', 400)
    out[table] = rows.map(decode)
  }
  return out
}

export const fail = (code: string, status = 400): never => {
  throw new SqlError(code, status)
}

/** Decimal arithmetic without binary noise: 0.1 + 0.2 is 0.3 here, as it was in Postgres. */
export const decimal = (n: number) => Number(n.toPrecision(15))
