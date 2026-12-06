import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepare, SqlError } from '../src/projectdb/sql'
import { ProjectDatabase } from '../src/projectdb/database'
import { LocalEngine } from '../src/projectdb/local'
import { dispatch } from '../src/projectdb/ops'

const db = () => new ProjectDatabase(new LocalEngine(':memory:'))
const owner = { scope: 'owner' as const }
const app = { scope: 'app' as const }

describe('prepare', () => {
  test('rewrites $n placeholders in order of appearance, leaving literals and comments alone', () => {
    const p = prepare("SELECT $2, '$1', \"$1\", $1, $2 -- $3\n", ['a', 'b'])
    expect(p.text).toBe("SELECT ?, '$1', \"$1\", ?, ? -- $3")
    expect(p.params).toEqual(['b', 'a', 'b'])
  })
  test('coerces JavaScript values', () => {
    expect(prepare('SELECT $1,$2,$3,$4', [true, null, { a: 1 }, new Date(0)]).params)
      .toEqual([1, null, '{"a":1}', '1970-01-01T00:00:00.000Z'])
  })
  test('one statement only; semicolons inside strings are fine', () => {
    expect(prepare("select ';' ;  ").text).toBe("select ';'")
    expect(() => prepare('select 1; drop table t')).toThrow('one statement')
    expect(() => prepare("select 1; 'x'")).toThrow('one statement')
  })
  test('classifies statements', () => {
    expect(prepare('select 1').kind).toBe('read')
    expect(prepare('WITH x AS (SELECT 1) SELECT * FROM x').kind).toBe('read')
    expect(prepare('WITH x AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM x)').kind).toBe('write')
    expect(prepare('insert into t values (1)').kind).toBe('write')
    expect(prepare('/* hi */ create table t (a)').kind).toBe('ddl')
    for (const s of ['pragma foreign_keys=off', 'attach database x as y', 'begin', 'vacuum'])
      expect(() => prepare(s)).toThrow(SqlError)
  })
  test('missing parameters are an error, not a NULL', () => {
    expect(() => prepare('select $2', ['a'])).toThrow('missing value for $2')
  })
})

describe('ProjectDatabase', () => {
  test('owner can change the schema; apps cannot', () => {
    const d = db()
    expect(d.query('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)', [], owner).kind).toBe('ddl')
    expect(() => d.query('DROP TABLE notes', [], app)).toThrow('schema changes')
    expect(() => d.query('SELECT * FROM _lovbase_meta', [], app)).toThrow('managed by Lovbase')
    expect(d.query('INSERT INTO notes VALUES ($1, $2) RETURNING id', ['n1', 'hi'], app)).toMatchObject({ rowCount: 1, rows: [{ id: 'n1' }] })
  })

  test('reads are capped and cannot write, even through a side door', () => {
    const d = db()
    d.query('CREATE TABLE n (v INTEGER)', [], owner)
    d.batch(Array.from({ length: 1005 }, (_, i) => ({ sql: 'INSERT INTO n VALUES ($1)', params: [i] })), owner)
    const r = d.query('SELECT v FROM n ORDER BY v', [], app)
    expect(r).toMatchObject({ rowCount: 1000, truncated: true, fields: ['v'] })
    expect(() => d.query('INSERT INTO n VALUES (1)', [], { ...app, readOnly: true })).toThrow('read_only')
  })

  test('a failing batch leaves nothing behind', () => {
    const d = db()
    d.query('CREATE TABLE n (v INTEGER NOT NULL)', [], owner)
    expect(() => d.batch([{ sql: 'INSERT INTO n VALUES (1)' }, { sql: 'INSERT INTO n VALUES (NULL)' }], app)).toThrow(SqlError)
    expect(d.query('SELECT count(*) AS c FROM n', [], app).rows[0]!.c).toBe(0)
  })

  test('describes tables as entities, with labels, options and links from the schema', () => {
    const d = db()
    d.query(`CREATE TABLE customers (id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')), name TEXT NOT NULL)`, [], owner)
    d.query(`CREATE TABLE orders (id TEXT PRIMARY KEY, customer_id TEXT REFERENCES customers(id), total NUMERIC, paid BOOLEAN DEFAULT 0, due DATE, status TEXT)`, [], owner)
    d.query(`INSERT INTO _lovbase_meta VALUES ('orders','','Orders',NULL), ('orders','status','Status','["open","closed"]')`, [], owner)
    const { entities, tables, ddl } = d.describe()
    expect(entities.map((e) => e.name)).toEqual(['customers', 'Orders'])
    expect(entities[0]!.fields).toEqual([{ id: 'customers.name', name: 'name', dbName: 'name', type: 'text', required: true }])
    const byName = Object.fromEntries(entities[1]!.fields.map((f) => [f.dbName, f]))
    expect(byName.customer_id).toMatchObject({ type: 'link', linkTo: 'customers' })
    expect(byName.total!.type).toBe('number')
    expect(byName.paid!.type).toBe('boolean')
    expect(byName.due!.type).toBe('date')
    expect(byName.status).toMatchObject({ type: 'select', name: 'Status', options: ['open', 'closed'] })
    expect(tables.find((t) => t.name === 'orders')!.columns.find((c) => c.name === 'customer_id')!.fkTable).toBe('customers')
    expect(ddl).toContain('CREATE TABLE orders')
    expect(ddl).not.toContain('_lovbase_meta')
  })

  test('a local database restores a snapshot in place, while another connection holds it open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-restore-'))
    try {
      const file = join(dir, 'p.sqlite'), snap = join(dir, 'p.snap')
      const a = new LocalEngine(file), b = new LocalEngine(file)
      const d = new ProjectDatabase(a)
      d.query(`CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, s TEXT)`, [], owner)
      d.query(`CREATE INDEX t_s ON t(s)`, [], owner)
      d.query(`INSERT INTO t (s) VALUES ('kept')`, [], app)
      a.exec(`VACUUM INTO '${snap}'`)
      d.query('DROP TABLE t', [], owner)
      d.query('CREATE TABLE other (x)', [], owner)
      a.replaceWith(snap)
      expect(b.exec('SELECT s FROM t').rows).toEqual([{ s: 'kept' }])
      expect(b.exec(`SELECT name FROM sqlite_schema WHERE name IN ('other', 't_s')`).rows).toEqual([{ name: 't_s' }])
      a.close(); b.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('dump reloads into an identical database', () => {
    const d = db()
    d.query(`CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT, b BLOB)`, [], owner)
    d.query(`INSERT INTO t VALUES (1, 'it''s', X'00ff')`, [], owner)
    const copy = new Database(':memory:')
    copy.exec(d.dump())
    expect(copy.query('SELECT s, hex(b) AS h FROM t').all()).toEqual([{ s: "it's", h: '00FF' }])
    expect(copy.query("SELECT count(*) AS n FROM sqlite_schema WHERE name='_lovbase_meta'").get()).toEqual({ n: 1 })
  })
})

describe('metering', () => {
  test('each reply carries the rows that operation read and wrote, not the running total', () => {
    const d = db()
    d.query('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)', [], owner)
    const write = dispatch(d, { op: 'batch', scope: 'app', statements: [
      { sql: 'INSERT INTO t (v) VALUES ($1)', params: ['a'] },
      { sql: 'INSERT INTO t (v) VALUES ($1)', params: ['b'] },
    ] })
    expect(write.usage?.rowsWritten).toBe(2)
    const read = dispatch(d, { op: 'query', sql: 'SELECT * FROM t', scope: 'app' })
    expect(read.usage).toEqual({ rowsRead: 2, rowsWritten: 0 })
  })
})
