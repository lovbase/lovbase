import 'reflect-metadata'
import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { localPool } from '@lovbase/core/platformdb/local'
import { storageOverageCredits } from '@lovbase/core/billing'
import { PLANS } from '@lovbase/core/plans'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { CreditsService } from '../src/modules/credits/credits.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { StorageUsageService } from '../src/modules/limits/storage-usage.service'

describe('storage past the included amount', () => {
  const pool = localPool(':memory:')
  const schema = new SchemaService(pool)
  const credits = new CreditsService(pool, schema)
  const limits = new LimitsService(pool, ConfigService.of({}), schema, credits)
  const storage = new StorageUsageService(pool, schema, limits, credits)
  const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12))
  const GB = 1024 ** 3

  /** An account keeping `overGb` more than its plan includes, in files. */
  async function account(plan: 'free' | 'pro', overGb: number) {
    await schema.ready()
    const id = 'storage-' + randomUUID(), project = 'p' + randomUUID().replaceAll('-', '').slice(0, 12)
    await pool.query('INSERT INTO "user"(id,name,email,plan) VALUES($1,$1,$2,$3)', [id, id + '@test.invalid', plan])
    await pool.query('INSERT INTO lb_projects(id,owner_id,ir) VALUES($1,$2,$3)', [project, id, '{}'])
    await pool.query("INSERT INTO lb_storage_files(key,user_id,project_id,category,bytes) VALUES($1,$2,$3,'attachments',$4)",
      ['file:' + id, id, project, PLANS[plan].storageMb * 1024 * 1024 + overGb * GB])
    return { id, project }
  }
  const charged = async (id: string) =>
    Number((await pool.query("SELECT coalesce(sum(credits),0) AS n FROM lb_credits WHERE user_id=$1 AND kind='storage'", [id])).rows[0].n)
  const spendAll = (id: string) => credits.charge(id, { kind: 'message', credits: PLANS.pro.credits, idempotencyKey: 'spend:' + id })

  test('a month of it is charged once a day, and adds up to the monthly price', async () => {
    const { id } = await account('pro', 10)
    for (let d = 1; d <= 30; d++) {
      await storage.measure(day(d))
      await storage.measure(day(d))
    }
    expect(await charged(id)).toBe(storageOverageCredits(10 * 1024 * 30))
    expect(await charged(id)).toBe(240)
  })

  test('within the included amount nothing is charged, and Free is never charged', async () => {
    const within = await account('pro', 0), free = await account('free', 1)
    await storage.measure(day(1))
    expect(await charged(within.id)).toBe(0)
    expect(await charged(free.id)).toBe(0)
  })

  test('paid plans keep storing while there is usage left; Free stops at its limit', async () => {
    const pro = await account('pro', 1), free = await account('free', 0)
    const reserve = (a: { id: string; project: string }) =>
      limits.reserve({ userId: a.id, projectId: a.project, category: 'attachments', key: 'more:' + randomUUID() }, 1000)
    await reserve(pro)
    await expect(reserve(free)).rejects.toThrow('quota reached')
    await spendAll(pro.id)
    await expect(reserve(pro)).rejects.toThrow('raise your spending limit')
  })

  test('with nothing left to pay from nothing is charged', async () => {
    const { id } = await account('pro', 10)
    await spendAll(id)
    await storage.measure(day(1))
    expect(await charged(id)).toBe(0)
  })
})
