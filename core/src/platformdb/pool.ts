import type { Row } from '../projectdb/database'
import { PlatformSqlError, type Reply } from './server'

// ── A `pg.Pool` look-alike over the platform database ──
// The platform's services were written against `pg`: `pool.query(sql, params)`, and for a
// transaction `pool.connect()`, `BEGIN`, queries, `COMMIT`/`ROLLBACK`, `release()`. This keeps that
// shape so they only change their SQL (Postgres → SQLite), not their structure. `$1` placeholders
// keep working; SQLite constraint errors carry Postgres' codes (`23505` and friends).

export type QueryResult<R = Row> = { rows: R[]; rowCount: number; fields: { name: string }[] }

export interface Queryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<R = any>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>>
}
export interface PoolClient extends Queryable {
  release(): void
}
export interface Pool extends Queryable {
  connect(): Promise<PoolClient>
  /** Brings the schema to `version`; see `PlatformServer.migrate`. */
  migrate(version: string, statements: readonly string[]): Promise<void>
  end(): Promise<void>
}

/** Where statements go: a local file, or the platform Durable Object. */
export interface PlatformBackend {
  begin(session: string): Promise<void>
  exec(session: string | null, sql: string, params: readonly unknown[]): Promise<Reply>
  commit(session: string): Promise<void>
  rollback(session: string): Promise<void>
  migrate(version: string, statements: readonly string[]): Promise<void>
  close?(): Promise<void> | void
}

const result = <R>(r: Reply): QueryResult<R> => ({
  rows: r.rows as R[],
  rowCount: r.changes || r.rows.length,
  fields: r.columns.map((name) => ({ name })),
})

const EMPTY: QueryResult<never> = { rows: [], rowCount: 0, fields: [] }

/** Transaction control statements, recognised so callers can keep writing them. */
function control(sql: string): 'begin' | 'commit' | 'rollback' | null {
  const s = sql.trim().replace(/;$/, '').toLowerCase()
  if (/^(begin|start transaction)\b/.test(s)) return 'begin'
  if (/^(commit|end)\b/.test(s)) return 'commit'
  if (/^rollback\s*$/.test(s) || s === 'abort') return 'rollback'
  if (/^(savepoint|release|rollback\s+to)\b/.test(s)) throw new PlatformSqlError('savepoints are not supported on the platform database')
  return null
}

export function createPool(backend: PlatformBackend): Pool {
  return {
    async query(sql, params = []) {
      if (control(sql)) throw new PlatformSqlError('BEGIN/COMMIT need a client from pool.connect()')
      return result(await backend.exec(null, sql, params))
    },
    async connect() {
      const session = crypto.randomUUID()
      let open = false
      return {
        async query(sql, params = []) {
          const c = control(sql)
          if (c === 'begin') {
            if (open) throw new PlatformSqlError('a transaction is already open on this client')
            await backend.begin(session)
            open = true
            return EMPTY
          }
          if (c) {
            if (!open) return EMPTY
            open = false
            await (c === 'commit' ? backend.commit(session) : backend.rollback(session))
            return EMPTY
          }
          return result(await backend.exec(open ? session : null, sql, params))
        },
        release() {
          // A client handed back mid-transaction must not keep the database: roll it back.
          if (open) { open = false; void backend.rollback(session).catch(() => {}) }
        },
      }
    },
    migrate: (version, statements) => backend.migrate(version, statements),
    async end() { await backend.close?.() },
  }
}
