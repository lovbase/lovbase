import {
  CompiledQuery,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type Kysely,
  type QueryResult,
} from 'kysely'
import type { Pool, PoolClient, Queryable } from '../../database/pool.provider'

// ── Better Auth over the platform database ──
// Better Auth talks to its tables through Kysely. Our platform database is SQLite behind a
// `pg.Pool`-shaped facade, so this is a Kysely dialect that compiles SQLite and sends each
// statement through that facade: `pool.query` on its own, or a client from `pool.connect()` for a
// transaction. Better Auth's SQLite mode (`type: 'sqlite'`) writes dates as ISO text and booleans
// as 0/1 and turns them back into Dates and booleans itself, so values pass through untouched.

/** One Kysely connection: auto-committed statements, or a pool client while a transaction is open. */
class PoolConnection implements DatabaseConnection {
  client: PoolClient | null = null

  constructor(private readonly pool: Pool) {}

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const target: Queryable = this.client ?? this.pool
    const r = await target.query(compiled.sql, compiled.parameters)
    return { rows: r.rows as R[], numAffectedRows: BigInt(r.rowCount ?? 0) }
  }

  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('streaming is not supported on the platform database')
  }
}

class PoolDriver implements Driver {
  constructor(private readonly pool: Pool) {}

  async init() {}
  async acquireConnection() { return new PoolConnection(this.pool) }
  async releaseConnection(conn: DatabaseConnection) {
    const c = conn as PoolConnection
    // A connection handed back with its transaction still open: the client rolls it back.
    c.client?.release()
    c.client = null
  }

  async beginTransaction(conn: DatabaseConnection) {
    const c = conn as PoolConnection
    const client = await this.pool.connect()
    try { await client.query('BEGIN') } catch (err) { client.release(); throw err }
    c.client = client
  }
  async commitTransaction(conn: DatabaseConnection) { await this.end(conn as PoolConnection, 'COMMIT') }
  async rollbackTransaction(conn: DatabaseConnection) { await this.end(conn as PoolConnection, 'ROLLBACK') }

  private async end(c: PoolConnection, sql: 'COMMIT' | 'ROLLBACK') {
    const client = c.client
    if (!client) return
    c.client = null
    try { await client.query(sql) } finally { client.release() }
  }

  async destroy() {}
}

/**
 * Kysely takes SQLite to be one connection and queues every query on a lock. Ours is not: the pool
 * runs statements side by side and keeps each transaction in a session of its own. In a Worker the
 * lock is also a promise shared between requests, which must not happen: whoever waits for a lock
 * another request holds fails when that request ends, and a request dropped while holding it never
 * gives it back, so nobody served by that isolate can sign in or be recognised again.
 */
class PlatformAdapter extends SqliteAdapter {
  override get supportsMultipleConnections() { return true }
}

/** A Kysely dialect over the platform pool. The pool's lifetime is the pool provider's business. */
export class PlatformDialect implements Dialect {
  constructor(private readonly pool: Pool) {}
  createAdapter() { return new PlatformAdapter() }
  createDriver() { return new PoolDriver(this.pool) }
  createQueryCompiler() { return new SqliteQueryCompiler() }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  createIntrospector(db: Kysely<any>) { return new SqliteIntrospector(db) }
}

/** What Better Auth's `database` option takes for a custom Kysely dialect. */
export const authDatabase = (pool: Pool) => ({ dialect: new PlatformDialect(pool), type: 'sqlite' as const })
