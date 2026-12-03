// ── The old Postgres-era IR, as SQLite tables ──
// Before projects had their own SQLite database, a project's schema was its IR, applied to a
// Postgres schema. Two things still meet that shape: the one-off migration (which reads the old
// columns' Postgres types) and community templates published before the move (which kept only
// the IR). Both build the same tables here, so a remixed old template looks like a migrated project.

export type IrField = { name: string; dbName: string; type: string; options?: string[]; linkTo?: string }
export type IrEntity = { id: string; name: string; dbName: string; fields: IrField[] }
export type Statement = { sql: string; params?: unknown[] }

const IDENT = /^[a-z][a-z0-9_]{0,58}$/i
export const qi = (s: string) => `"${s.replace(/"/g, '""')}"`

/** A random v4 UUID, as the old `gen_random_uuid()` primary keys were. */
export const UUID_DEFAULT = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`
export const CREATED_AT = `TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

/** A Postgres column type (information_schema `data_type`) as the SQLite type its values keep. */
export function sqliteType(pgType: string) {
  if (/^(smallint|integer|bigint)$/.test(pgType)) return 'INTEGER'
  if (/^(numeric|real|double precision)$/.test(pgType)) return 'REAL'
  if (pgType === 'boolean') return 'INTEGER'
  if (pgType === 'bytea') return 'BLOB'
  return 'TEXT'
}

/** The Postgres type the old DDL generator gave an IR field (its `data_type` spelling). */
export function pgTypeOf(field: IrField): string {
  switch (field.type) {
    case 'number': return 'numeric'
    case 'boolean': return 'boolean'
    case 'date': return 'timestamp with time zone'
    case 'link': return 'uuid'
    default: return 'text'
  }
}

/** Table names with every linked table before the tables linking to it. Only `tables` if given. */
export function tableOrder(entities: IrEntity[], tables: string[] = entities.map((e) => e.dbName)): string[] {
  const byId = new Map(entities.map((e) => [e.id, e]))
  const parents = (table: string) => (entities.find((e) => e.dbName === table)?.fields ?? [])
    .filter((f) => f.type === 'link' && f.linkTo).map((f) => byId.get(f.linkTo!)?.dbName).filter((t): t is string => !!t && t !== table)
  const ordered: string[] = []
  const visit = (t: string, seen = new Set<string>()) => {
    if (ordered.includes(t) || seen.has(t) || !tables.includes(t)) return
    seen.add(t)
    for (const p of parents(t)) visit(p, seen)
    ordered.push(t)
  }
  for (const t of tables) visit(t)
  return ordered
}

/**
 * `CREATE TABLE` for one table, its columns given with their Postgres types; `id` and `created_at`
 * become the platform's usual system columns, link fields foreign keys to their target's `id`.
 */
export function createTable(table: string, columns: { name: string; pgType: string }[], entities: IrEntity[]): string {
  const byId = new Map(entities.map((e) => [e.id, e]))
  const entity = entities.find((e) => e.dbName === table)
  const defs = columns.map(({ name: c, pgType }) => {
    if (c === 'id') return `id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT}`
    if (c === 'created_at') return `created_at ${CREATED_AT}`
    const field = entity?.fields.find((f) => f.dbName === c)
    const link = field?.type === 'link' && field.linkTo ? byId.get(field.linkTo) : undefined
    return `${qi(c)} ${sqliteType(pgType)}${link ? ` REFERENCES ${qi(link.dbName)}(id) DEFERRABLE INITIALLY DEFERRED` : ''}`
  })
  return `CREATE TABLE ${qi(table)} (${defs.join(', ')})`
}

/** The labels and select options SQLite cannot hold, as `_lovbase_meta` rows. */
export function metaStatements(entity: Pick<IrEntity, 'name' | 'dbName' | 'fields'>): Statement[] {
  const sql = `INSERT OR REPLACE INTO _lovbase_meta(table_name, column_name, label, options) VALUES (?, ?, ?, ?)`
  return [
    { sql, params: [entity.dbName, '', entity.name, null] },
    ...entity.fields.map((f) => ({
      sql, params: [entity.dbName, f.dbName, f.name, f.type === 'select' && f.options?.length ? JSON.stringify(f.options) : null],
    })),
  ]
}

/** An old IR's whole schema (tables and labels, no rows) as statements for the project's database. */
export function irToSqlite(ir: { entities?: IrEntity[] } | null | undefined): Statement[] {
  const entities = (ir?.entities ?? []).filter((e) => IDENT.test(e.dbName) && e.fields.every((f) => IDENT.test(f.dbName)))
  const out: Statement[] = []
  for (const table of tableOrder(entities)) {
    const entity = entities.find((e) => e.dbName === table)!
    const columns = [
      { name: 'id', pgType: 'uuid' }, { name: 'created_at', pgType: 'timestamp with time zone' },
      ...entity.fields.filter((f) => f.dbName !== 'id' && f.dbName !== 'created_at').map((f) => ({ name: f.dbName, pgType: pgTypeOf(f) })),
    ]
    out.push({ sql: createTable(table, columns, entities) }, ...metaStatements(entity))
  }
  return out
}
