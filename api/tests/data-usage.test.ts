import { addPerson, alone } from './fixtures/person'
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
import { CreditsService } from '../src/modules/credits/credits.service'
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
    await addPerson(pool, id, { plan })
    const project = await projects.create(alone(id))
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
    const r = await pool.query('SELECT requests FROM lb_data_usage WHERE workspace_id=$1 AND period=$2', [userId, dataApiPeriod()])
    expect(Number(r.rows[0].requests)).toBe(2)
  })

  test('past the allowance, metered calls are refused and the owner still gets through', async () => {
    const { userId, project } = await account()
    await pool.query(
      'INSERT INTO lb_data_usage(workspace_id, period, requests) VALUES ($1, $2, $3)',
      [userId, dataApiPeriod(), PLANS.free.dataApi.requests],
    )
    await expect(data.query(project, 'SELECT * FROM t', [], 'app', { metered: true })).rejects.toBeInstanceOf(PlanLimit)
    await expect(data.query(project, 'SELECT * FROM t', [], 'app')).resolves.toBeDefined()
  })

  test('a paid plan has more room for the same usage', async () => {
    const { userId, project } = await account('pro')
    await pool.query(
      'INSERT INTO lb_data_usage(workspace_id, period, requests) VALUES ($1, $2, $3)',
      [userId, dataApiPeriod(), PLANS.free.dataApi.requests],
    )
    await expect(data.query(project, 'SELECT 1', [], 'app', { metered: true })).resolves.toBeDefined()
  })

  describe('with credits left', () => {
    const credits = new CreditsService(pool, schema)
    /** Another process each time: nothing cached, nothing unsaved. */
    const fresh = () => new DataUsageService(pool, hosted, schema, credits)
    const over = async (userId: string, writes: number) => {
      await pool.query(
        `INSERT INTO lb_data_usage(workspace_id, period, rows_written) VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, period) DO UPDATE SET rows_written = excluded.rows_written`,
        [userId, dataApiPeriod(), PLANS.free.dataApi.rowsWritten + writes])
    }
    const billed = async (userId: string) => (await pool.query(
      `SELECT credits, cost_usd FROM lb_credits WHERE workspace_id=$1 AND kind='data_api' ORDER BY id`, [userId])).rows

    test('the app keeps running and the excess is charged once, then only the difference', async () => {
      const { userId } = await account()
      await credits.grant(userId, 1000, { source: 'purchase' })
      await over(userId, 1_000_000)
      await Promise.all([fresh().assertWithin(userId), fresh().assertWithin(userId)])
      await fresh().assertWithin(userId)
      expect((await billed(userId)).map((r) => r.credits)).toEqual([120])
      expect(Number((await billed(userId))[0].cost_usd)).toBeCloseTo(1, 6)
      await over(userId, 1_500_000)
      await fresh().assertWithin(userId)
      expect((await billed(userId)).map((r) => r.credits)).toEqual([120, 60])
    })

    test('inside the allowance nothing is charged', async () => {
      const { userId } = await account()
      await over(userId, -1)
      await fresh().assertWithin(userId)
      expect(await billed(userId)).toEqual([])
    })

    test('once the credits are gone the calls are refused, and a top-up brings them back', async () => {
      const { userId } = await account()
      await credits.charge(userId, { kind: 'message', credits: PLANS.free.credits })
      await over(userId, 1_000_000)
      await expect(fresh().assertWithin(userId)).rejects.toBeInstanceOf(PlanLimit)
      expect(await billed(userId)).toEqual([])
      await credits.grant(userId, 1000, { source: 'purchase' })
      await expect(fresh().assertWithin(userId)).resolves.toBeUndefined()
    })

    test('use that is still in memory is charged too, with no stored month yet', async () => {
      const { userId } = await account()
      await credits.grant(userId, 1000, { source: 'purchase' })
      const service = fresh()
      await service.record(userId, { rowsRead: 0, rowsWritten: PLANS.free.dataApi.rowsWritten + 1_000_000 })
      await service.assertWithin(userId)
      expect((await billed(userId)).map((r) => r.credits)).toEqual([120])
    })
  })

  test('local development counts but never refuses', async () => {
    const { userId } = await account()
    await pool.query(
      'INSERT INTO lb_data_usage(workspace_id, period, requests) VALUES ($1, $2, $3)',
      [userId, dataApiPeriod(), PLANS.free.dataApi.requests * 2],
    )
    const local = new DataUsageService(pool, cfg, schema)
    await expect(local.assertWithin(userId)).resolves.toBeUndefined()
  })
})
