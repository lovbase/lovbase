import { codeOnly, ident, prepare, SqlError, type SqlValue, type StatementKind } from './sql'

// ── One project's database ──
// Every project has its own SQLite database: a Durable Object in production, a file on disk for
// development and tests. This class is everything that sits on top of the engine, and it
// runs unchanged in both places — the code goes to the data, so a multi-step operation is one
// synchronous transaction rather than a conversation over the network.

export type Row = Record<string, SqlValue>

/** The engine underneath: SQLite, synchronous, one connection. */
export interface SqlEngine {
  exec(sql: string, params?: SqlValue[]): { rows: Row[]; columns: string[] }
  /** Runs `fn` atomically. A throw rolls everything back and propagates. */
  transaction<T>(fn: () => T): T
  /** Bytes the database occupies on disk. */
  size(): number
  /**
   * Rows read and written since the engine opened, as the database counts them (a full scan reads
   * every row; an index entry is a row written). Diffed around each operation to meter it.
   */
  usage?(): RowUsage
}

export type RowUsage = { rowsRead: number; rowsWritten: number }

/**
 * Who is asking. `app` is a generated app or a share link holding the workspace token: rows only.
 * `owner` is the project's owner and the agent acting for them: rows and schema.
 */
export type Scope = 'app' | 'owner'
export type QueryOptions = { scope: Scope; readOnly?: boolean }

export type SqlResult = {
  rows: Row[]
  rowCount: number
  fields: string[]
  truncated: boolean
  kind: StatementKind
}

export type ColumnInfo = { name: string; type: string; nullable: boolean; pk: boolean; fkTable: string | null; hasDefault: boolean }
export type TableInfo = { name: string; rows: number; columns: ColumnInfo[] }

export type FieldType = 'text' | 'number' | 'boolean' | 'date' | 'select' | 'link'
export type FieldView = { id: string; name: string; dbName: string; type: FieldType; required: boolean; options?: string[]; linkTo?: string }
export type EntityView = { id: string; name: string; dbName: string; fields: FieldView[] }

/** What the database contains, in the shape the rest of Lovbase reads (the former IR). */
export type Description = { entities: EntityView[]; ddl: string; tables: TableInfo[] }

export const MAX_ROWS = 1000
export const META_TABLE = '_lovbase_meta'

/**
 * Labels and select options: the two things a SQLite schema cannot say about itself. The agent
 * keeps this table in step with the tables it creates; nothing else depends on it being complete.
 */
const META_DDL = `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL DEFAULT '',
  label TEXT,
  options TEXT,
  PRIMARY KEY (table_name, column_name)
)`

/** Internal tables: SQLite's own, Cloudflare's (`_cf_`), and ours. */
const INTERNAL = /^(sqlite_|_cf_|_lovbase_)/i

class Rollback extends Error {}

export class ProjectDatabase {
  /** Nesting depth: only the outermost level opens a transaction on the engine. */
  private depth = 0

  constructor(readonly engine: SqlEngine) {
    engine.exec(META_DDL)
  }

  private tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn()
    this.depth++
    try { return this.engine.transaction(fn) } finally { this.depth-- }
  }

  /** One statement under the scope's rules. Reads can never change anything, whatever they say. */
  query(raw: string, params: readonly unknown[] = [], opts: QueryOptions): SqlResult {
    const p = prepare(raw, params)
    this.allow(p.kind, raw, opts)
    return this.run(p.text, p.params, p.kind)
  }

  /** Several statements, all or nothing (the table editor's commit). */
  batch(statements: { sql: string; params?: readonly unknown[] }[], opts: QueryOptions): { affected: number; kinds: StatementKind[] } {
    const prepared = statements.map((s) => {
      const p = prepare(s.sql, s.params ?? [])
      this.allow(p.kind, s.sql, opts)
      return p
    })
    return this.atomic(() => {
      let affected = 0
      for (const p of prepared) affected += this.run(p.text, p.params, p.kind).rowCount
      return { affected, kinds: prepared.map((p) => p.kind) }
    })
  }

  /** Run `fn` against the engine in one transaction (template commands, seeding, imports). */
  atomic<T>(fn: () => T): T {
    try { return this.tx(fn) }
    catch (err) { throw asSqlError(err) }
  }

  size(): number {
    return this.engine.size()
  }

  private allow(kind: StatementKind, raw: string, { scope, readOnly }: QueryOptions) {
    if (readOnly && kind !== 'read') throw new SqlError('read_only', 403)
    if (scope === 'app') {
      if (kind === 'ddl') throw new SqlError('schema changes go through Lovbase, not the data API', 403)
      if (/\b_lovbase_/i.test(codeOnly(raw))) throw new SqlError(`${META_TABLE} is managed by Lovbase`, 403)
    }
  }

  private run(text: string, params: SqlValue[], kind: StatementKind): SqlResult {
    try {
      if (kind === 'read') {
        // Inside a transaction that is always rolled back: a function with side effects, or a
        // statement the classifier misread, still cannot leave a trace.
        // (Inside an outer transaction the caller already owns the outcome.)
        const sql = `SELECT * FROM (${text}) LIMIT ${MAX_ROWS + 1}`
        let out!: { rows: Row[]; columns: string[] }
        if (this.depth > 0) out = this.engine.exec(sql, params)
        else {
          try {
            this.tx(() => {
              out = this.engine.exec(sql, params)
              throw new Rollback()
            })
          } catch (err) { if (!(err instanceof Rollback)) throw err }
        }
        const truncated = out.rows.length > MAX_ROWS
        const rows = truncated ? out.rows.slice(0, MAX_ROWS) : out.rows
        return { rows: rows.map(plain), rowCount: rows.length, fields: out.columns, truncated, kind }
      }
      return this.tx(() => {
        const out = this.engine.exec(text, params)
        const changes = kind === 'write' ? Number(this.engine.exec('SELECT changes() AS n').rows[0]?.n ?? 0) : 0
        return { rows: out.rows.map(plain), rowCount: changes, fields: out.columns, truncated: false, kind }
      })
    } catch (err) {
      throw asSqlError(err)
    }
  }

  // ── What is in it ──

  /** Tables, their columns, row counts, the DDL that recreates them, and the entity view. */
  describe({ counts = true } = {}): Description {
    const objects = this.engine.exec(
      `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid`,
    ).rows as { type: string; name: string; tbl_name: string; sql: string }[]
    const visible = objects.filter((o) => !INTERNAL.test(o.tbl_name))
    const meta = new Map<string, { label: string | null; options: string | null }>()
    for (const m of this.engine.exec(`SELECT table_name, column_name, label, options FROM ${META_TABLE}`).rows)
      meta.set(`${m.table_name}.${m.column_name}`, { label: m.label as string | null, options: m.options as string | null })

    const tables: TableInfo[] = []
    const entities: EntityView[] = []
    for (const t of visible.filter((o) => o.type === 'table')) {
      const columns = this.pragma('table_info', t.name) as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[]
      const fks = new Map((this.pragma('foreign_key_list', t.name) as { table: string; from: string }[]).map((f) => [f.from, f.table]))
      const rows = counts ? Number(this.engine.exec(`SELECT count(*) AS n FROM ${ident(t.name)}`).rows[0]?.n ?? 0) : 0
      tables.push({
        name: t.name, rows,
        columns: columns.map((c) => ({
          name: c.name, type: c.type || 'ANY', nullable: !c.notnull, pk: c.pk > 0,
          fkTable: fks.get(c.name) ?? null, hasDefault: c.dflt_value != null,
        })),
      })
      const tableMeta = meta.get(`${t.name}.`)
      entities.push({
        id: t.name, name: tableMeta?.label || t.name, dbName: t.name,
        fields: columns
          .filter((c) => !(c.name === 'id' && c.pk > 0) && c.name !== 'created_at')
          .map((c) => {
            const m = meta.get(`${t.name}.${c.name}`)
            const options = parseOptions(m?.options)
            const linkTo = fks.get(c.name)
            return {
              id: `${t.name}.${c.name}`, name: m?.label || c.name, dbName: c.name,
              type: linkTo ? 'link' : options ? 'select' : typeOf(c.type),
              required: !!c.notnull && c.dflt_value == null,
              ...(options ? { options } : {}), ...(linkTo ? { linkTo } : {}),
            }
          }),
      })
    }
    const ddl = visible.map((o) => o.sql.trim() + ';').join('\n\n')
    return { entities, ddl, tables }
  }

  /** `PRAGMA x("t")`, or the table-valued form where the statement form is not available. */
  private pragma(name: 'table_info' | 'foreign_key_list', table: string): Row[] {
    try { return this.engine.exec(`PRAGMA ${name}(${ident(table)})`).rows }
    catch { return this.engine.exec(`SELECT * FROM pragma_${name}(?)`, [table]).rows }
  }

  /** The whole database as SQL text that `sqlite3` can load. */
  dump(): string {
    const objects = this.engine.exec(
      `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid`,
    ).rows as { type: string; name: string; tbl_name: string; sql: string }[]
    const mine = objects.filter((o) => !/^(sqlite_|_cf_)/i.test(o.tbl_name))
    const out = ['-- Lovbase project database (SQLite)', 'PRAGMA foreign_keys=OFF;', 'BEGIN TRANSACTION;']
    for (const t of mine.filter((o) => o.type === 'table')) {
      out.push(t.sql.trim() + ';')
      for (const row of this.engine.exec(`SELECT * FROM ${ident(t.name)}`).rows)
        out.push(`INSERT INTO ${ident(t.name)} VALUES(${Object.values(row).map(literal).join(',')});`)
    }
    for (const o of mine.filter((x) => x.type !== 'table')) out.push(o.sql.trim() + ';')
    out.push('COMMIT;', '')
    return out.join('\n')
  }
}

function typeOf(declared: string): FieldType {
  const t = declared.toUpperCase()
  if (t.includes('BOOL')) return 'boolean'
  if (t.includes('DATE') || t.includes('TIME')) return 'date'
  if (/INT|REAL|FLOA|DOUB|NUM|DEC/.test(t)) return 'number'
  return 'text'
}

function parseOptions(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v : undefined
  } catch { return undefined }
}

/** Plain JSON-friendly values: integers beyond 2^53 become strings rather than losing digits. */
function plain(row: Row): Row {
  let copy: Row | null = null
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'bigint') (copy ??= { ...row })[k] = Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
  }
  return copy ?? row
}

function literal(v: SqlValue): string {
  if (v === null) return 'NULL'
  if (typeof v === 'number' || typeof v === 'bigint') return String(v)
  if (v instanceof Uint8Array) return `X'${[...v].map((b) => b.toString(16).padStart(2, '0')).join('')}'`
  return `'${v.replace(/'/g, "''")}'`
}

/** Errors with a status (ours, and template commands') pass through; anything else is SQLite's. */
function asSqlError(err: unknown): Error {
  if (err instanceof Rollback) return err
  if (err instanceof Error && typeof (err as { status?: unknown }).status === 'number') return err
  const message = err instanceof Error ? err.message : String(err)
  // Bun's SQLite prefixes the code ("SQLITE_CONSTRAINT: msg"); a Durable Object's appends it
  // ("msg: SQLITE_CONSTRAINT"). Either way a trigger's RAISE(ABORT,'code') must arrive as `code`.
  const clean = message.replace(/^SQLITE_\w+:\s*/, '').replace(/:\s*SQLITE_\w+$/, '')
  return new SqlError(clean, /not authorized|SQLITE_AUTH/i.test(message) ? 403 : 400)
}
