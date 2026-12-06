import 'reflect-metadata'
import { afterAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { dataApiPeriod } from '@lovbase/core/billing'
import { PLANS } from '@lovbase/core/plans'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { PlanLimit } from '../src/common/errors'
import { LimitsService } from '../src/modules/limits/limits.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { ProjectsService } from '../src/modules/projects/projects.service'

describe('the data API allowance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lovbase-data-usage-'))
  const pool = localPool(':memory:')
  const cfg = ConfigService.of({ DATA_DIR: dir })
  // The hosted product enforces; the database itself stays local for the test.
  const hosted = ConfigService.of({ DATA_DIR: dir, DATA: 'cloudflare' })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const usage = new DataUsageService(pool, hosted, schema)
  const data = new ProjectDataService(pool, schema, new ProjectDbService(cfg), limits, usage)
  const projects = new ProjectsService(pool, schema, data, limits)

  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function account(plan = 'free') {
    await schema.ready()
    const id = 'usage-' + randomUUID()
    await pool.query('INSERT INTO "user"(id,name,email,plan) VALUES($1,$1,$2,$3)', [id, id + '@test.invalid', plan])
    const project = await projects.create(id)
    await data.query(project, 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)', [], 'owner')
    return { userId: id, project }
  }

  test('only metered calls count, and each counts its rows', async () => {
    const { userId, project } = await account()
    await data.query(project, 'INSERT INTO t (v) VALUES ($1)', ['owner'], 'app')
    await data.query(project, 'INSERT INTO t (v) VALUES ($1)', ['visitor'], 'app', { metered: true })
    await data.query(project, 'SELECT * FROM t', [], 'app', { metered: true })
    const { used } = await usage.usage(userId)
    expect(used.requests).toBe(2)
    expect(used.rowsWritten).toBeGreaterThanOrEqual(1)
    expect(used.rowsRead).toBeGreaterThanOrEqual(2)
  })

  test('counts reach the platform database on flush, added to what is there', async () => {
    const { userId, project } = await account()
    await data.query(project, 'SELECT 1', [], 'app', { metered: true })
    await usage.flush()
    await data.query(project, 'SELECT 1', [], 'app', { metered: true })
    await usage.flush()
    const r = await pool.query('SELECT requests FROM lb_data_usage WHERE user_id=$1 AND period=$2', [userId, dataApiPeriod()])
    expect(Number(r.rows[0].requests)).toBe(2)
  })

  test('past the allowance, metered calls are refused and the owner still gets through', async () => {
    const { userId, project } = await account()
    await pool.query(
      'INSERT INTO lb_data_usage(user_id, period, requests) VALUES ($1, $2, $3)',
      [userId, dataApiPeriod(), PLANS.free.dataApi.requests],
    )
    await expect(data.query(project, 'SELECT * FROM t', [], 'app', { metered: true })).rejects.toBeInstanceOf(PlanLimit)
    await expect(data.query(project, 'SELECT * FROM t', [], 'app')).resolves.toBeDefined()
  })

  test('a paid plan has more room for the same usage', async () => {
    const { userId, project } = await account('pro')
    await pool.query(
      'INSERT INTO lb_data_usage(user_id, period, requests) VALUES ($1, $2, $3)',
      [userId, dataApiPeriod(), PLANS.free.dataApi.requests],
    )
    await expect(data.query(project, 'SELECT 1', [], 'app', { metered: true })).resolves.toBeDefined()
  })

  test('self-hosted installs count but never refuse', async () => {
    const { userId } = await account()
    await pool.query(
      'INSERT INTO lb_data_usage(user_id, period, requests) VALUES ($1, $2, $3)',
      [userId, dataApiPeriod(), PLANS.free.dataApi.requests * 2],
    )
    const local = new DataUsageService(pool, cfg, schema)
    await expect(local.assertWithin(userId)).resolves.toBeUndefined()
  })
})
