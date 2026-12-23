import { bind, codeOnly } from '../projectdb/sql'
import type { Row, SqlEngine } from '../projectdb/database'
import { commitUndo, installUndo, rollbackUndo, startUndo, undoPending } from './undo'

// ── The platform database, served one transaction at a time ──
// Lovbase's own tables (accounts, projects, billing, …) live in one SQLite database. Callers talk
// to it the way they talked to Postgres — statements, and transactions they open, query inside and
// close — and this is the side that answers: one transaction holds the database at a time, others
// wait their turn, and a transaction whose caller went quiet is rolled back so it cannot wedge it.

export type Reply = { rows: Row[]; columns: string[]; changes: number }

/** An error with Postgres' SQLSTATE, so code written against `pg` keeps recognising it. */
export class PlatformSqlError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message)
    this.name = 'PlatformSqlError'
  }
}

const CODES: [RegExp, string][] = [
  [/UNIQUE constraint failed|PRIMARY KEY/i, '23505'],
  [/FOREIGN KEY constraint failed/i, '23503'],
  [/NOT NULL constraint failed/i, '23502'],
  [/CHECK constraint failed/i, '23514'],
  [/database is locked|SQLITE_BUSY/i, '40001'],
]
export function sqlError(err: unknown): PlatformSqlError {
  if (err instanceof PlatformSqlError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new PlatformSqlError(message, CODES.find(([re]) => re.test(message))?.[1])
}

/** How a transaction is held: real BEGIN on a local file, an undo log in a Durable Object. */
export interface TxControl {
  begin(): void
  commit(): void
  rollback(): void
}

export const localTx = (engine: SqlEngine): TxControl => ({
  begin: () => { engine.exec('BEGIN IMMEDIATE') },
  commit: () => { engine.exec('COMMIT') },
  rollback: () => { engine.exec('ROLLBACK') },
})

/** For an engine that cannot hold BEGIN across calls: changes are recorded and replayed backwards. */
export function undoTx(engine: SqlEngine): TxControl {
  installUndo(engine)
  // The process stopped mid-transaction last time: what it left behind was never committed.
  if (undoPending(engine)) rollbackUndo(engine)
  return { begin: () => startUndo(engine), commit: () => commitUndo(engine), rollback: () => rollbackUndo(engine) }
}

const firstWord = (sql: string) => /^\s*([a-z]+)/i.exec(codeOnly(sql))?.[1]?.toLowerCase() ?? ''
const WRITES = new Set(['insert', 'update', 'delete', 'replace'])
const DDL = new Set(['create', 'alter', 'drop'])

// The start of a comment that marks a statement to run once, before its name: see `migrate`.
export const ONCE = '/* once:'
const onceName = (sql: string) => sql.startsWith(ONCE) ? sql.slice(ONCE.length, sql.indexOf(' */')) : undefined

export class PlatformServer {
  private holder: string | null = null
  private readonly waiting: (() => void)[] = []
  private lease: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly engine: SqlEngine,
    private readonly tx: TxControl,
    private readonly opts: { leaseMs?: number; onSchemaChange?: () => void } = {},
  ) {}

  /** Opens a transaction for `session`, after any transaction ahead of it. */
  async begin(session: string) {
    await this.acquire(session)
    try { this.tx.begin() } catch (err) { this.release(); throw sqlError(err) }
    this.touch()
  }

  /** A statement, inside the caller's open transaction or (no session) on its own. */
  async exec(session: string | null, sql: string, params: readonly unknown[] = []): Promise<Reply> {
    if (session) {
      if (this.holder !== session) throw new PlatformSqlError('transaction is no longer open (timed out or ended)', '25P02')
      this.touch()
      return this.run(sql, params)
    }
    const mine = `auto:${crypto.randomUUID()}`
    await this.acquire(mine)
    try { return this.run(sql, params) } finally { this.release() }
  }

  commit(session: string) { this.end(session, true) }
  rollback(session: string) { this.end(session, false) }

  /**
   * Runs the schema's statements unless `version` is already recorded, then records it. All of it
   * happens here, in one call without an await in between: a caller that goes away cannot leave it
   * half done, and a schema change costs one round trip instead of one per statement.
   * Every statement must be safe to run again, except those marked `once`. They bring over a
   * database made by an older version: each name runs in one successful migration only, and a
   * statement about a table or column that is not there has nothing to do and is skipped.
   */
  async migrate(version: string, statements: readonly string[]) {
    const mine = `migrate:${crypto.randomUUID()}`
    await this.acquire(mine)
    try {
      this.engine.exec(`CREATE TABLE IF NOT EXISTS lb_schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)`)
      if (this.engine.exec(`SELECT value FROM lb_schema_version WHERE id = 1`).rows[0]?.value === version) return
      this.engine.exec(`CREATE TABLE IF NOT EXISTS lb_schema_once (name TEXT PRIMARY KEY)`)
      const done = new Set(this.engine.exec(`SELECT name FROM lb_schema_once`).rows.map((r) => String(r.name)))
      const names = new Set<string>()
      try {
        for (const sql of statements) {
          const name = onceName(sql)
          if (name !== undefined) {
            if (done.has(name)) continue
            names.add(name)
          }
          try { this.engine.exec(sql) } catch (err) {
            if (name !== undefined && /no such (table|column)/i.test(String((err as Error)?.message ?? err))) continue
            // SQLite has no `ADD COLUMN IF NOT EXISTS`: a column added by an earlier run is already there.
            if (/^\s*ALTER TABLE \S+ ADD COLUMN/i.test(sql) && /duplicate column name/i.test(String((err as Error)?.message ?? err))) continue
            throw err
          }
        }
        for (const name of names) this.engine.exec(`INSERT OR IGNORE INTO lb_schema_once (name) VALUES (?)`, [name])
      } finally {
        // Once for the lot, and also after a failure: whatever did change has to be accounted for.
        this.opts.onSchemaChange?.()
      }
      this.engine.exec(`INSERT INTO lb_schema_version (id, value) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value`, [version])
    } catch (err) {
      throw sqlError(err)
    } finally {
      this.release()
    }
  }

  private end(session: string, keep: boolean) {
    if (this.holder !== session) {
      if (keep) throw new PlatformSqlError('transaction is no longer open (timed out or ended)', '25P02')
      return
    }
    try { (keep ? this.tx.commit : this.tx.rollback)() } catch (err) { throw sqlError(err) } finally { this.release() }
  }

  private run(sql: string, params: readonly unknown[]): Reply {
    try {
      const { text, params: values } = bind(sql, params)
      const word = firstWord(text)
      const { rows, columns } = this.engine.exec(text, values)
      const changes = WRITES.has(word) || word === 'with' ? Number(this.engine.exec('SELECT changes() AS n').rows[0]?.n ?? 0) : 0
      if (DDL.has(word)) this.opts.onSchemaChange?.()
      return { rows, columns, changes }
    } catch (err) {
      throw sqlError(err)
    }
  }

  private async acquire(session: string) {
    while (this.holder !== null) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.holder = session
  }

  private release() {
    clearTimeout(this.lease)
    this.lease = undefined
    this.holder = null
    this.waiting.shift()?.()
  }

  /** A transaction idle for longer than the lease is abandoned: rolled back, and the next one goes. */
  private touch() {
    clearTimeout(this.lease)
    const holder = this.holder
    this.lease = setTimeout(() => {
      if (this.holder !== holder || !holder) return
      try { this.tx.rollback() } catch { /* nothing left to undo */ }
      this.release()
    }, this.opts.leaseMs ?? 30_000)
  }
}
