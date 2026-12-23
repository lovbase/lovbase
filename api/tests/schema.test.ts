import 'reflect-metadata'
import { describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import type { Pool } from '../src/database/pool.provider'
import { SchemaService } from '../src/database/schema.service'

describe('preparing the platform schema', () => {
  test('a changed schema takes one call however many callers there are, and then nothing', async () => {
    const real = localPool(':memory:')
    let queries = 0, migrations = 0
    const pool: Pool = {
      ...real,
      query: (sql, params) => { queries++; return real.query(sql, params) },
      migrate: (v, s) => { migrations++; return real.migrate(v, s) },
    }
    const schema = new SchemaService(pool)
    await schema.ready()
    expect({ queries, migrations }).toEqual({ queries: 1, migrations: 1 })
    await Promise.all([schema.ready(), schema.ready()])
    expect({ queries, migrations }).toEqual({ queries: 1, migrations: 1 })
    // Another instance on the same, already current, database: one question, no work.
    await new SchemaService(pool).ready()
    expect({ queries, migrations }).toEqual({ queries: 2, migrations: 1 })
  })

  test('a caller that never comes back does not hold up the next one', async () => {
    const real = localPool(':memory:')
    let first = true
    // What a Worker does to a request whose visitor left: its call never settles.
    const pool: Pool = { ...real, query: (sql, params) => first ? (first = false, new Promise(() => {})) : real.query(sql, params) }
    const schema = new SchemaService(pool)
    void schema.ready()
    await schema.ready()
    expect((await real.query('SELECT count(*) AS n FROM lb_projects')).rows[0].n).toBe(0)
  })

  test('a database from before the MCP and connection features were removed loses their tables, rows included', async () => {
    const real = localPool(':memory:')
    await real.query(`CREATE TABLE lb_mcp_clients (id TEXT PRIMARY KEY)`)
    await real.query(`CREATE TABLE lb_mcp_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES lb_mcp_clients(id))`)
    await real.query(`CREATE TABLE lb_mcp_tokens (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES lb_mcp_grants(id))`)
    await real.query(`INSERT INTO lb_mcp_clients VALUES ('c')`)
    await real.query(`INSERT INTO lb_mcp_grants VALUES ('g', 'c')`)
    await real.query(`INSERT INTO lb_mcp_tokens VALUES ('t', 'g')`)
    await new SchemaService(real).ready()
    const left = await real.query(`SELECT name FROM sqlite_master WHERE name LIKE 'lb_mcp_%' OR name LIKE 'lb_composio_%' OR name LIKE '%connection%' OR name = 'lb_sheet_imports'`)
    expect(left.rows).toEqual([])
    // Once only: a later feature may take one of the names, and the next schema change must leave it alone.
    await real.query(`CREATE TABLE lb_mcp_clients (id TEXT PRIMARY KEY)`)
    await real.query(`UPDATE lb_schema_version SET value = 'older'`)
    await new SchemaService(real).ready()
    expect((await real.query(`SELECT count(*) AS n FROM lb_mcp_clients`)).rows[0].n).toBe(0)
  })
})
