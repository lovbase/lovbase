/**
 * One-off: copy Lovbase's old Postgres database into the SQLite platform database and each
 * project's own database.
 *
 *   OLD_DATABASE_URL=postgres://…  bun api/scripts/migrate-from-postgres.ts --to local:/tmp/lovbase-rehearsal
 *   OLD_DATABASE_URL=postgres://…  SANDBOX_URL=https://lovbase.app SANDBOX_INTERNAL_TOKEN=… \
 *     bun api/scripts/migrate-from-postgres.ts --to cloudflare
 *
 * Platform tables are copied by the columns both sides have, values converted to the SQLite
 * shapes (ISO text times, 0/1 booleans, JSON text). Each project's old schema `p_<id>` becomes
 * tables in its own database, with `_lovbase_meta` labels from its IR. Re-runnable: rows already
 * there are kept (INSERT OR IGNORE), and a project whose database already has tables is skipped.
 */
import 'reflect-metadata'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { SQL } from 'bun'
import { createPool, type Pool } from '@lovbase/core/platformdb'
import { localPool } from '@lovbase/core/platformdb/local'
import { ConfigService } from '../src/config/config.service'
import { httpBackend } from '../src/database/pool.provider'
import { SchemaService } from '../src/database/schema.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import type { Description } from '@lovbase/core/projectdb'

const target = process.argv[process.argv.indexOf('--to') + 1] ?? ''
if (!process.env.OLD_DATABASE_URL || !/^(local:.+|cloudflare)$/.test(target)) {
  console.error('usage: OLD_DATABASE_URL=… bun api/scripts/migrate-from-postgres.ts --to local:<dir> | cloudflare')
  process.exit(2)
}

const pg = new SQL(process.env.OLD_DATABASE_URL, { max: 4 })
const local = target.startsWith('local:') ? resolve(target.slice(6)) : null
const cfg = ConfigService.of(local
  ? { DATA: 'local', DATA_DIR: local }
  : { DATA: 'cloudflare', SANDBOX_URL: process.env.SANDBOX_URL ?? '', SANDBOX_INTERNAL_TOKEN: process.env.SANDBOX_INTERNAL_TOKEN ?? '' })
if (local) mkdirSync(local, { recursive: true })
const pool: Pool = local ? localPool(resolve(local, 'platform.sqlite')) : createPool(httpBackend(cfg.sandboxUrl, cfg.env.SANDBOX_INTERNAL_TOKEN))
const projects = new ProjectDbService(cfg)
const qi = (s: string) => `"${s.replace(/"/g, '""')}"`

// The new runtime's own state, and tables the old database never had.
const SKIP = new Set(['lb_schema_version', 'lb_sandbox_leases', 'lb_sandbox_waiting', 'lb_sandbox_counters',
  'lb_sandbox_marks', 'lb_job_heartbeats', 'lb_scheduled', 'lb_billing_leases'])
// Durable Objects bind at most 100 parameters per statement.
const MAX_PARAMS = 100

/** A Postgres value as the SQLite column wants it. */
function convert(v: unknown, type: string): unknown {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v instanceof Uint8Array) return new Uint8Array(v)
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : String(v)
  if (typeof v === 'object') return JSON.stringify(v)
  if (typeof v === 'string' && /^(INTEGER|REAL)/i.test(type) && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v)
  return v
}

async function insertRows(table: string, cols: string[], rows: unknown[][], fills: (string | null)[] = []) {
  const per = Math.max(1, Math.floor(MAX_PARAMS / cols.length))
  // A NULL where the new column is NOT NULL with a default takes the default.
  const slot = (j: number) => fills[j] ? `coalesce(?, ${fills[j]})` : '?'
  const tuple = (r: unknown[]) => `(${r.map((_, j) => slot(j)).join(',')})`
  const into = `INSERT INTO ${qi(table)} (${cols.map(qi).join(',')}) VALUES `
  // Only a duplicate is skipped silently (a re-run); any other refusal is reported.
  const tail = ' ON CONFLICT DO NOTHING'
  let written = 0, failed = 0
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per)
    try {
      written += (await pool.query(toDollar(into + chunk.map(tuple).join(',') + tail), chunk.flat())).rowCount
    } catch {
      // One bad row (an orphan whose parent is gone) must not take the chunk with it.
      for (const row of chunk) {
        try { written += (await pool.query(toDollar(into + tuple(row) + tail), row)).rowCount }
        catch (err) { failed++; if (failed <= 3) console.warn(`  ${table}: skipped a row (${(err as Error).message})`) }
      }
    }
  }
  return { written, failed }
}
/** The platform pool speaks `$n`. */
function toDollar(sql: string) { let n = 0; return sql.replace(/\?/g, () => `$${++n}`) }

async function copyPlatform() {
  await new SchemaService(pool).ready()
  const tables = (await pool.query(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_lb\\_%' ESCAPE '\\' ORDER BY rowid`))
    .rows.map((r) => String(r.name)).filter((t) => !SKIP.has(t))
  const oldTables = new Set((await pg`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`).map((r: { table_name: string }) => r.table_name))
  for (const table of tables) {
    if (!oldTables.has(table)) { console.log(`- ${table}: not in the old database`); continue }
    const newCols = (await pool.query(`PRAGMA table_info(${qi(table)})`)).rows
      .map((r) => ({ name: String(r.name), type: String(r.type), fill: Number(r.notnull) && r.dflt_value != null ? String(r.dflt_value) : null }))
    const oldCols = new Set((await pg`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`).map((r: { column_name: string }) => r.column_name))
    const cols = newCols.filter((c) => oldCols.has(c.name))
    const dropped = [...oldCols].filter((c) => !newCols.some((n) => n.name === c))
    let read = 0, written = 0, failed = 0
    for (let offset = 0; ; offset += 1000) {
      const page = await pg.unsafe(`SELECT ${cols.map((c) => qi(c.name)).join(',')} FROM public.${qi(table)} ORDER BY ctid LIMIT 1000 OFFSET ${offset}`) as Record<string, unknown>[]
      if (!page.length) break
      const r = await insertRows(table, cols.map((c) => c.name), page.map((row) => cols.map((c) => convert(row[c.name], c.type))), cols.map((c) => c.fill))
      written += r.written; failed += r.failed; read += page.length
    }
    console.log(`${failed ? '!' : '✓'} ${table}: ${read} read, ${written} written${read - written - failed ? `, ${read - written - failed} already there` : ''}${failed ? `, ${failed} REFUSED` : ''}${dropped.length ? ` (old columns not carried: ${dropped.join(', ')})` : ''}`)
  }

  // Work that was in flight belongs to the old workers, which are gone.
  await pool.query(`UPDATE lb_jobs SET status = 'interrupted', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
      error = coalesce(error, 'Lovbase moved to a new platform while this ran; please retry')
    WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')`)
  // Template demos are rebuilt by the new code on first view, in the new format.
  const demos = (await pool.query(`SELECT id FROM lb_projects WHERE owner_id = '__templates__'`)).rows.map((r) => String(r.id))
  for (const id of demos) {
    await pool.query('DELETE FROM lb_template_instances WHERE project_id = $1', [id])
    await pool.query('DELETE FROM lb_app_files WHERE app_id IN (SELECT id FROM lb_apps WHERE project_id = $1)', [id])
    await pool.query('DELETE FROM lb_apps WHERE project_id = $1', [id])
    await pool.query('DELETE FROM lb_projects WHERE id = $1', [id])
  }
}

// ── Project data ──

type Field = { name: string; dbName: string; type: string; options?: string[]; linkTo?: string }
type Entity = { id: string; name: string; dbName: string; fields: Field[] }

const UUID = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`
const CREATED_AT = `TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

function sqliteType(pgType: string) {
  if (/^(smallint|integer|bigint)$/.test(pgType)) return 'INTEGER'
  if (/^(numeric|real|double precision)$/.test(pgType)) return 'REAL'
  if (pgType === 'boolean') return 'INTEGER'
  if (pgType === 'bytea') return 'BLOB'
  return 'TEXT'
}

async function copyProject(id: string, irText: unknown) {
  const schema = `p_${id}`
  const tables = (await pg`SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} AND table_type = 'BASE TABLE'`)
    .map((r: { table_name: string }) => r.table_name) as string[]
  if (!tables.length) return 'no tables'
  const existing = (await projects.call<Description>(id, { op: 'describe', counts: false })).result
  if (existing.entities.length) return 'already has tables'
  let ir: { entities?: Entity[] } = {}
  try { ir = typeof irText === 'string' ? JSON.parse(irText) : (irText as object) ?? {} } catch { /* no labels then */ }
  const entities = ir.entities ?? []
  const byId = new Map(entities.map((e) => [e.id, e]))

  // Referenced tables first, so every row's parent is already there when it arrives.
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

  const ddl: { sql: string; params?: unknown[] }[] = []
  const inserts: { sql: string; params: unknown[] }[] = []
  for (const table of ordered) {
    const entity = entities.find((e) => e.dbName === table)
    const cols = await pg`SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name = ${table} ORDER BY ordinal_position` as { column_name: string; data_type: string }[]
    const defs = cols.map(({ column_name: c, data_type: t }) => {
      if (c === 'id') return `id TEXT PRIMARY KEY DEFAULT ${UUID}`
      if (c === 'created_at') return `created_at ${CREATED_AT}`
      const field = entity?.fields.find((f) => f.dbName === c)
      const link = field?.type === 'link' && field.linkTo ? byId.get(field.linkTo) : undefined
      return `${qi(c)} ${sqliteType(t)}${link ? ` REFERENCES ${qi(link.dbName)}(id) DEFERRABLE INITIALLY DEFERRED` : ''}`
    })
    ddl.push({ sql: `CREATE TABLE ${qi(table)} (${defs.join(', ')})` })
    if (entity) {
      ddl.push({ sql: `INSERT OR REPLACE INTO _lovbase_meta(table_name, column_name, label, options) VALUES (?, '', ?, NULL)`, params: [table, entity.name] })
      for (const f of entity.fields) ddl.push({
        sql: `INSERT OR REPLACE INTO _lovbase_meta(table_name, column_name, label, options) VALUES (?, ?, ?, ?)`,
        params: [table, f.dbName, f.name, f.type === 'select' && f.options?.length ? JSON.stringify(f.options) : null],
      })
    }
    const types = cols.map((c) => sqliteType(c.data_type))
    const rows = await pg.unsafe(`SELECT ${cols.map((c) => qi(c.column_name)).join(',')} FROM ${qi(schema)}.${qi(table)}`) as Record<string, unknown>[]
    const per = Math.max(1, Math.floor(MAX_PARAMS / cols.length))
    for (let i = 0; i < rows.length; i += per) {
      const chunk = rows.slice(i, i + per)
      inserts.push({
        sql: `INSERT INTO ${qi(table)} (${cols.map((c) => qi(c.column_name)).join(',')}) VALUES ${chunk.map(() => `(${cols.map(() => '?').join(',')})`).join(',')}`,
        params: chunk.flatMap((r) => cols.map((c, j) => convert(r[c.column_name], types[j]))),
      })
    }
  }
  // Tables, labels and rows in one transaction: a project either arrives whole or not at all.
  const r = await projects.call(id, { op: 'batch', statements: [...ddl, ...inserts], scope: 'owner' })
  const { entities: described, ddl: text } = (await projects.call<Description>(id, { op: 'describe', counts: false })).result
  await pool.query(`UPDATE lb_projects SET ir = json_object('version', 1, 'appName', name, 'entities', json($2)), ddl = $3 WHERE id = $1`,
    [id, JSON.stringify(described), text])
  await pool.query(`INSERT INTO lb_storage_files(key, user_id, project_id, category, bytes)
      SELECT 'database:' || id, owner_id, id, 'database', $2 FROM lb_projects
       WHERE id = $1 AND owner_id IN (SELECT id FROM "user")  -- system-owned projects count against nobody
    ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes`, [id, r.size])
  return `${tables.length} tables, ${inserts.reduce((n, s) => n + s.params.length, 0)} values`
}

async function copyProjects() {
  const rows = (await pool.query(`SELECT id, ir FROM lb_projects WHERE owner_id IS NOT NULL ORDER BY created_at`)).rows
  let done = 0, failed = 0
  for (const row of rows) {
    const id = String(row.id)
    try { console.log(`  project ${id}: ${await copyProject(id, row.ir)}`); done++ }
    catch (err) { failed++; console.warn(`✗ project ${id}: ${(err as Error).message}`) }
  }
  console.log(`✓ project databases: ${done} handled, ${failed} failed`)
}

try {
  console.log(`→ platform tables (${local ? `local ${local}` : 'Cloudflare'})`)
  await copyPlatform()
  console.log('→ project databases')
  await copyProjects()
} finally {
  await pg.close()
  projects.onApplicationShutdown()
  await pool.end().catch(() => {})
}
