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
})
