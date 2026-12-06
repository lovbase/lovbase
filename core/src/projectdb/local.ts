import { createRequire } from 'node:module'
import type { Row, SqlEngine } from './database'
import type { SqlValue } from './sql'

// ── SQLite on the local disk ──
// Development and tests keep each project's database as a file. Bun ships
// `bun:sqlite` and cannot load `node:sqlite`; Node is the other way round. Both are synchronous,
// which is what lets the same `ProjectDatabase` run here and inside a Durable Object.

type Stmt = { all(...p: SqlValue[]): unknown[]; columnNames?: string[]; columns?: () => { name: string }[]; finalize?: () => void }
type Driver = { prepare(sql: string): Stmt; exec(sql: string): void; close(): void }

function open(file: string): Driver {
  // Resolved on first use, so importing this module is harmless where neither exists (Workers).
  const require = createRequire(import.meta.url)
  if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
    const { Database } = require('bun:sqlite') as { Database: new (f: string, o?: object) => Driver & { query: unknown } }
    return new Database(file, { create: true, safeIntegers: false })
  }
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (f: string) => Driver }
  return new DatabaseSync(file)
}

export class LocalEngine implements SqlEngine {
  private readonly db: Driver
  private savepoints = 0
  /** Rows handed back. SQLite does not count scanned rows for us here, so locally this is a floor. */
  private rowsRead = 0

  constructor(readonly file: string) {
    this.db = open(file)
    // What a Durable Object does by default: foreign keys are enforced.
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA journal_mode = WAL')
    // Another process (the worker beside the web server) may hold the write lock for a moment.
    this.db.exec('PRAGMA busy_timeout = 5000')
  }

  exec(sql: string, params: SqlValue[] = []): { rows: Row[]; columns: string[] } {
    const stmt = this.db.prepare(sql)
    try {
      const rows = stmt.all(...params) as Row[]
      this.rowsRead += rows.length
      const columns = stmt.columnNames ?? stmt.columns?.().map((c) => c.name) ?? Object.keys(rows[0] ?? {})
      return { rows, columns }
    } finally {
      // bun:sqlite defers closing the file while any statement is left unfinalized.
      stmt.finalize?.()
    }
  }

  /**
   * Replaces everything in this database with the contents of another database file, in one
   * transaction — the file itself stays in place, so other connections (another process included)
   * simply see the new contents.
   */
  replaceWith(source: string) {
    const quote = (s: string) => `"${s.replace(/"/g, '""')}"`
    this.db.exec(`ATTACH DATABASE '${source.replace(/'/g, "''")}' AS lb_restore`)
    this.db.exec('PRAGMA foreign_keys = OFF')
    try {
      this.transaction(() => {
        type Obj = { type: string; name: string; sql: string | null }
        const objects = (schema: string) => this.exec(
          `SELECT type, name, sql FROM ${schema}.sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`,
        ).rows as unknown as Obj[]
        for (const o of objects('main').toReversed()) {
          if (o.type === 'index' && !o.sql) continue
          this.exec(`DROP ${o.type.toUpperCase()} IF EXISTS main.${quote(o.name)}`)
        }
        const incoming = objects('lb_restore')
        for (const o of incoming) {
          if (!o.sql) continue
          this.exec(o.sql)
          if (o.type === 'table') this.exec(`INSERT INTO main.${quote(o.name)} SELECT * FROM lb_restore.${quote(o.name)}`)
        }
        const sequences = this.exec(`SELECT 1 FROM lb_restore.sqlite_schema WHERE name = 'sqlite_sequence'`).rows.length > 0
        if (sequences) {
          this.exec('DELETE FROM main.sqlite_sequence')
          this.exec('INSERT INTO main.sqlite_sequence SELECT * FROM lb_restore.sqlite_sequence')
        }
      })
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON')
      this.db.exec('DETACH DATABASE lb_restore')
    }
  }

  transaction<T>(fn: () => T): T {
    const name = `lb_${++this.savepoints}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const out = fn()
      this.db.exec(`RELEASE ${name}`)
      return out
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}`)
      this.db.exec(`RELEASE ${name}`)
      throw err
    } finally {
      this.savepoints--
    }
  }

  size(): number {
    const page = this.exec('PRAGMA page_size').rows[0]?.page_size
    const count = this.exec('PRAGMA page_count').rows[0]?.page_count
    return Number(page ?? 0) * Number(count ?? 0)
  }

  usage() {
    const stmt = this.db.prepare('SELECT total_changes() AS n')
    try { return { rowsRead: this.rowsRead, rowsWritten: Number((stmt.all()[0] as { n: number }).n) } }
    finally { stmt.finalize?.() }
  }

  close() {
    this.db.close()
  }
}
