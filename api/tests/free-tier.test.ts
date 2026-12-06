import 'reflect-metadata'
import { describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { FREE_WELCOME_CREDITS } from '@lovbase/core/plans'
import { randomUUID } from 'node:crypto'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { CreditsService, OutOfCredits } from '../src/modules/credits/credits.service'
import { measureRequest } from '../src/modules/billing/run-rounding'

describe('the free tier', () => {
  const pool = localPool(':memory:')
  const schema = new SchemaService(pool)
  // One dollar for every free account together, so a test can use it up.
  const credits = new CreditsService(pool, schema, ConfigService.of({ FREE_MONTHLY_BUDGET_USD: '1' }))

  async function account(plan = 'free') {
    await schema.ready()
    const id = 'free-' + randomUUID()
    await pool.query('INSERT INTO "user"(id,name,email,plan) VALUES($1,$1,$2,$3)', [id, id + '@test.invalid', plan])
    return id
  }
  const spent = async () => (await credits.freeBudget()).spentUsd
  const resetBudget = () => pool.query('DELETE FROM lb_free_spend')

  test('a free account gets its welcome credits once, a paid one none', async () => {
    const free = await account(), pro = await account('pro')
    await credits.ensureWelcome(free)
    await new CreditsService(pool, schema).ensureWelcome(free) // another process, same account
    await credits.ensureWelcome(pro)
    expect((await credits.balanceOf(free)).bonus).toBe(FREE_WELCOME_CREDITS)
    expect((await credits.balanceOf(pro)).bonus).toBe(0)
  })

  test('the welcome is for new accounts: not one already building, nor one in debt', async () => {
    const used = await account(), owes = await account()
    await credits.charge(used, { kind: 'message', idempotencyKey: 'w:' + used, credits: 1, costUsd: 0.001 })
    await pool.query('UPDATE "user" SET credit_debt = 10 WHERE id = $1', [owes])
    await credits.ensureWelcome(used)
    await credits.ensureWelcome(owes)
    const welcomes = await pool.query("SELECT count(*) AS n FROM lb_credit_grants WHERE source = 'welcome' AND user_id IN ($1, $2)", [used, owes])
    expect(Number(welcomes.rows[0].n)).toBe(0)
  })

  test('free spend is counted in provider dollars, paid plans are not', async () => {
    await resetBudget()
    const free = await account(), pro = await account('pro')
    await credits.charge(free, { kind: 'message', idempotencyKey: 'a:' + free, credits: 10, costUsd: 0.05 })
    await credits.charge(pro, { kind: 'message', idempotencyKey: 'a:' + pro, credits: 10, costUsd: 0.05 })
    expect(await spent()).toBeCloseTo(0.05, 9)
    // The same charge again is the same charge: idempotent, so not counted twice.
    await credits.charge(free, { kind: 'message', idempotencyKey: 'a:' + free, credits: 10, costUsd: 0.05 })
    expect(await spent()).toBeCloseTo(0.05, 9)
  })

  test('credits someone bought are not a gift and do not count toward the free budget', async () => {
    await resetBudget()
    const free = await account()
    await credits.grant(free, 100, { source: 'purchase', ref: 'pack:' + free, amountUsd: 5 })
    // The month's 30 are spent first, so 20 of these 50 come from the pack: 30/50 of the cost counts.
    await credits.charge(free, { kind: 'message', idempotencyKey: 'b:' + free, credits: 50, costUsd: 0.5 })
    expect(await spent()).toBeCloseTo(0.3, 9)
  })

  test('once the free budget is spent, free work waits; paid and purchased work does not', async () => {
    await resetBudget()
    const free = await account(), pro = await account('pro'), buyer = await account()
    await credits.grant(buyer, 50, { source: 'purchase', ref: 'pack:' + buyer, amountUsd: 5 })
    await expect(credits.assert(free, 'message')).resolves.toBeDefined()
    await pool.query('INSERT INTO lb_free_spend(period, cost_usd) VALUES ($1, 1)', [(await credits.freeBudget()).period])
    const refused = await credits.assert(free, 'message').catch((e) => e)
    expect(refused).toBeInstanceOf(OutOfCredits)
    expect(refused.reason).toBe('free_budget')
    await expect(credits.assert(pro, 'message')).resolves.toBeDefined()
    await expect(credits.assert(buyer, 'message')).resolves.toBeDefined()
  })

  test('a run is rounded up once, not every request', async () => {
    const user = await account(), runId = 'run-' + randomUUID()
    const charge = { credits: 1, raw: 0.4, costUsd: 0.003, tier: 'fast' as const }
    const project = 'p' + randomUUID().replace(/-/g, '').slice(0, 20)
    await pool.query("INSERT INTO lb_projects(id, owner_id, ir) VALUES ($1, $2, '{}')", [project, user])
    const charged: number[] = []
    for (let i = 0; i < 5; i++) {
      const id = randomUUID()
      await pool.query('INSERT INTO lb_model_requests(id,run_id,user_id,project_id,model,byok) VALUES($1,$2,$3,$4,$5,$6)',
        [id, runId, user, project, 'gpt-6-luna', 0])
      charged.push(await measureRequest(pool, { id, runId, usage: { inTokens: 1, outTokens: 1 }, charge }))
    }
    // 5 × 0.4 = 2.0: two credits for the run, where per-request rounding charged five.
    expect(charged).toEqual([1, 0, 1, 0, 0])
    expect(charged.reduce((a, b) => a + b, 0)).toBe(2)
  })
})
