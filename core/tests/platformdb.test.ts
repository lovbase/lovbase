import { describe, expect, test } from 'bun:test'
import { LocalEngine } from '../src/projectdb/local'
import { createPool, PlatformServer, undoTx, type Pool } from '../src/platformdb'
import { localPool, serverBackend } from '../src/platformdb/local'

const schema = async (pool: Pool) => {
  await pool.query(`CREATE TABLE parents (id TEXT PRIMARY KEY, name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0)`)
  await pool.query(`CREATE TABLE kids (id INTEGER PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id) ON DELETE CASCADE, label TEXT)`)
}

/** The Durable Object's way of holding a transaction (undo log), on a local engine. */
function undoPool(leaseMs?: number) {
  const engine = new LocalEngine(':memory:')
  const server = new PlatformServer(engine, undoTx(engine), { leaseMs, onSchemaChange: () => undoTx(engine) })
  return { pool: createPool(serverBackend(server)), engine }
}

for (const [name, make] of [['local file', () => localPool(':memory:')], ['undo log', () => undoPool().pool]] as const) {
  describe(`platform pool (${name})`, () => {
    test('pg-style statements, $n parameters and rowCount', async () => {
      const pool = make()
      await schema(pool)
      const ins = await pool.query('INSERT INTO parents (id, name) VALUES ($1, $2), ($3, $2) RETURNING id', ['a', 'x', 'b'])
      expect(ins.rows).toEqual([{ id: 'a' }, { id: 'b' }])
      expect((await pool.query('UPDATE parents SET n = n + 1')).rowCount).toBe(2)
      expect((await pool.query('SELECT count(*) AS c FROM parents WHERE name = $1', ['x'])).rows[0].c).toBe(2)
    })

    test('ROLLBACK undoes inserts, updates and deletes, cascades included', async () => {
      const pool = make()
      await schema(pool)
      await pool.query(`INSERT INTO parents (id, name) VALUES ('p', 'before')`)
      await pool.query(`INSERT INTO kids (parent_id, label) VALUES ('p', 'k1'), ('p', 'k2')`)
      const c = await pool.connect()
      await c.query('BEGIN')
      await c.query(`UPDATE parents SET name = 'after', n = 5 WHERE id = 'p'`)
      await c.query(`INSERT INTO parents (id, name) VALUES ('q', 'new')`)
      await c.query(`DELETE FROM parents WHERE id = 'p'`)
      expect((await c.query('SELECT count(*) AS c FROM kids')).rows[0].c).toBe(0)
      await c.query('ROLLBACK')
      c.release()
      expect((await pool.query('SELECT id, name, n FROM parents ORDER BY id')).rows).toEqual([{ id: 'p', name: 'before', n: 0 }])
      expect((await pool.query('SELECT label FROM kids ORDER BY id')).rows).toEqual([{ label: 'k1' }, { label: 'k2' }])
    })

    test('COMMIT keeps changes; transactions take turns', async () => {
      const pool = make()
      await schema(pool)
      await pool.query(`INSERT INTO parents (id, name) VALUES ('p', 'x')`)
      const a = await pool.connect(), b = await pool.connect()
      await a.query('BEGIN')
      const { n } = (await a.query(`SELECT n FROM parents WHERE id = 'p'`)).rows[0]
      // b's read-then-write waits for a to finish instead of reading the same n.
      const second = (async () => {
        await b.query('BEGIN')
        const cur = (await b.query(`SELECT n FROM parents WHERE id = 'p'`)).rows[0].n
        await b.query(`UPDATE parents SET n = $1 WHERE id = 'p'`, [cur + 1])
        await b.query('COMMIT')
      })()
      await new Promise((r) => setTimeout(r, 10))
      await a.query(`UPDATE parents SET n = $1 WHERE id = 'p'`, [n + 1])
      await a.query('COMMIT')
      await second
      expect((await pool.query(`SELECT n FROM parents WHERE id = 'p'`)).rows[0].n).toBe(2)
    })

    test('constraint failures carry Postgres codes', async () => {
      const pool = make()
      await schema(pool)
      await pool.query(`INSERT INTO parents (id, name) VALUES ('p', 'x')`)
      await expect(pool.query(`INSERT INTO parents (id, name) VALUES ('p', 'y')`)).rejects.toMatchObject({ code: '23505' })
      await expect(pool.query(`INSERT INTO kids (parent_id) VALUES ('nope')`)).rejects.toMatchObject({ code: '23503' })
    })

    test('a schema is applied once per version, and a new one is safe to apply over it', async () => {
      const pool = make()
      const v1 = [`CREATE TABLE IF NOT EXISTS parents (id TEXT PRIMARY KEY, name TEXT NOT NULL)`, `ALTER TABLE parents ADD COLUMN n INTEGER NOT NULL DEFAULT 0`]
      await Promise.all([pool.migrate('1', v1), pool.migrate('1', v1)])
      await pool.query(`INSERT INTO parents (id, name) VALUES ('p', 'x')`)
      await pool.migrate('1', ['this would fail if it ran'])
      await pool.migrate('2', [...v1, `ALTER TABLE parents ADD COLUMN extra TEXT`])
      expect((await pool.query('SELECT * FROM parents')).rows).toEqual([{ id: 'p', name: 'x', n: 0, extra: null }])
      // A column the migration added is covered by ROLLBACK like any other.
      const c = await pool.connect()
      await c.query('BEGIN')
      await c.query(`UPDATE parents SET extra = 'changed'`)
      await c.query('ROLLBACK')
      expect((await pool.query('SELECT extra FROM parents')).rows).toEqual([{ extra: null }])
    })

    test('a schema that fails is not recorded, and the database stays usable', async () => {
      const pool = make()
      await expect(pool.migrate('1', [`CREATE TABLE a (id INTEGER)`, 'nonsense'])).rejects.toThrow('nonsense')
      await pool.migrate('1', [`CREATE TABLE IF NOT EXISTS a (id INTEGER)`, `CREATE TABLE b (id INTEGER)`])
      expect((await pool.query('SELECT count(*) AS c FROM b')).rows[0].c).toBe(0)
    })

    test('a client released mid-transaction rolls back', async () => {
      const pool = make()
      await schema(pool)
      const c = await pool.connect()
      await c.query('BEGIN')
      await c.query(`INSERT INTO parents (id, name) VALUES ('p', 'x')`)
      c.release()
      expect((await pool.query('SELECT count(*) AS c FROM parents')).rows[0].c).toBe(0)
    })
  })
}

describe('undo log', () => {
  test('an abandoned transaction is rolled back when its lease runs out', async () => {
    const { pool } = undoPool(30)
    await schema(pool)
    const c = await pool.connect()
    await c.query('BEGIN')
    await c.query(`INSERT INTO parents (id, name) VALUES ('p', 'x')`)
    await new Promise((r) => setTimeout(r, 60))
    expect((await pool.query('SELECT count(*) AS c FROM parents')).rows[0].c).toBe(0)
    await expect(c.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' })
  })

  test('a restart mid-transaction rolls back what it left behind', async () => {
    const { pool, engine } = undoPool()
    await schema(pool)
    await pool.query(`INSERT INTO parents (id, name) VALUES ('p', 'kept')`)
    const c = await pool.connect()
    await c.query('BEGIN')
    await c.query(`UPDATE parents SET name = 'half-done'`)
    // The object restarts: a new server over the same storage.
    undoTx(engine)
    expect(engine.exec('SELECT name FROM parents').rows).toEqual([{ name: 'kept' }])
  })
})
