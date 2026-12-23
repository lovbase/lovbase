import 'reflect-metadata'
import { afterEach, describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPool, PlatformServer, undoTx } from '@lovbase/core/platformdb'
import { localPool, serverBackend } from '@lovbase/core/platformdb/local'
import { LocalEngine } from '@lovbase/core/projectdb/local'
import type { Pool } from '../src/database/pool.provider'
import { SchemaService } from '../src/database/schema.service'

/** As the platform database runs in production: no BEGIN, undo triggers on every table. */
function durablePool(): Pool {
  const engine = new LocalEngine(':memory:')
  return createPool(serverBackend(new PlatformServer(engine, undoTx(engine), { onSchemaChange: () => undoTx(engine) }), () => engine.close()))
}

const LATER = '2099-01-01T00:00:00.000Z', START = '2026-12-01T00:00:00.000Z'

/** A row in every table that changed, for person `u`. `n` keeps numbered ids apart. */
const rowsOf = (u: string, n: number): [table: string, row: Record<string, unknown>][] => [
  ['lb_folders', { id: `${u}-folder`, owner_id: u, name: 'Clients' }],
  ['lb_projects', { id: `${u}-p`, owner_id: u, name: 'Shop', ir: '{"entities":[]}', folder_id: `${u}-folder`, share_token: `${u}-share` }],
  ['lb_apps', { id: `${u}-app`, project_id: `${u}-p`, slug: `${u}-shop`, published_at: START }],
  ['lb_credits', { idempotency_key: `${u}-turn`, user_id: u, project_id: `${u}-p`, kind: 'message', credits: 40, wallet_debit: 15, overage_credits: 5 }],
  ['lb_credit_grants', { id: n, user_id: u, credits: 500, source: 'topup', amount_usd: 5, ref: `${u}-session` }],
  ['lb_wallet_lots', { grant_id: n, user_id: u, source: 'topup', credits: 500, remaining: 480, consumed: 15, revoked: 5 }],
  ['lb_billing_refunds', { stripe_refund_id: `${u}-re`, stripe_charge_id: 'ch', stripe_account_id: 'acct', stripe_mode: 'test', user_id: u, amount_cents: 5, original_amount_cents: 500, cumulative_refunded_cents: 5, status: 'succeeded' }],
  ['lb_credit_reversals', { id: n, user_id: u, refund_id: `${u}-re`, grant_id: n, granted_credits: 500, target_credits: 5, revoked_unused_credits: 5, used_credits: 0, debt_credits: 0 }],
  ['lb_credit_debt_entries', { entry_key: `${u}-debt`, user_id: u, delta: 3, reversal_id: n, reason: 'refund' }],
  ['lb_subscription_revocations', { subscription_id: `${u}-old-sub`, user_id: u, charge_id: 'ch', reason: 'refund' }],
  ['lb_billing_actions', { action_key: `${u}-action`, kind: 'cancel', user_id: u, payload: '{}' }],
  ['lb_team_profiles', { name: `Studio ${u}`, user_id: u, kind: 'agency', currency: 'USD', about: 'Two people' }],
  ['lb_billing_sync', { version: 4 + n, user_id: u }],
  ['lb_checkout_sessions', { id: `${u}-cs`, user_id: u, kind: 'plan', target: 'pro', yearly: 1, status: 'complete' }],
  ['lb_overage', { credits: 5 + n, user_id: u, period_start: START, period_end: LATER }],
  ['lb_usage_alerts', { level: 'allowance', user_id: u, period_start: START }],
  ['lb_storage_files', { key: `${u}/a.png`, user_id: u, project_id: `${u}-p`, category: 'attachment', bytes: 1234 }],
  ['lb_storage_reservations', { id: `${u}-r`, key: `${u}/b.png`, user_id: u, project_id: `${u}-p`, category: 'attachment', bytes: 10, delta: 10, expires_at: LATER }],
  ['lb_publish_reservations', { app_id: `${u}-app`, user_id: u, expires_at: LATER }],
  ['lb_data_usage', { requests: 9 + n, user_id: u, period: '2026-12', rows_read: 99, rows_written: 3, billed_credits: 1 }],
  ['lb_storage_usage', { mb_days: 12.5 + n, user_id: u, period: '2026-12', sampled_on: '2026-12-20', billed_credits: 2 }],
]
const PEOPLE = [['ana', 1], ['ben', 2]] as const

const billing = (u: string) => ({
  plan: 'pro', plan_since: START, period_start: START, credits_bonus: 7, spend_limit: 2000, stripe_customer_id: `cus_${u}`, stripe_subscription_id: `sub_${u}`,
  stripe_account_id: 'acct', stripe_mode: 'test', stripe_paid_until: LATER, stripe_paid_start: START, stripe_status: 'active', stripe_interval: 'month',
  stripe_cancel_at_period_end: 1, stripe_renewed_at: START, credit_debt: 3, paid_credit_locked: 1, wallet_lots_ready: 1,
})

async function insert(pool: Pool, table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row)
  await pool.query(`INSERT INTO "${table}"(${columns.join(',')}) VALUES(${columns.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row))
}

/** Everything is where it was, and belongs to the personal workspace of the person who had it. */
async function check(pool: Pool) {
  for (const [u, n] of PEOPLE) {
    const w = (await pool.query('SELECT * FROM lb_workspaces WHERE id = $1', [u])).rows
    expect(w).toHaveLength(1)
    expect(w[0]).toMatchObject({ personal_of: u, ...billing(u) })
    expect((await pool.query('SELECT user_id, role FROM lb_workspace_members WHERE workspace_id = $1', [u])).rows).toEqual([{ user_id: u, role: 'owner' }])
    for (const [table, row] of rowsOf(u, n)) {
      const { owner_id, user_id, ...rest } = row
      const expected = (owner_id ?? user_id) === undefined ? rest : { ...rest, workspace_id: u }
      const [column, value] = Object.entries(rest)[0]!
      // `level` is the one first column that both people share.
      const found = (await pool.query(`SELECT * FROM ${table} WHERE ${column} = $1`, [value])).rows.filter((r) => table !== 'lb_usage_alerts' || r.workspace_id === u)
      expect(found).toHaveLength(1)
      expect({ table, ...found[0] }).toMatchObject({ table, ...expected })
    }
    expect((await pool.query('SELECT created_by FROM lb_projects WHERE id = $1', [`${u}-p`])).rows[0].created_by).toBe(u)
  }
  expect((await pool.query(`SELECT name FROM sqlite_master WHERE substr(name, 1, 5) = '_was_'`)).rows).toEqual([])
  expect((await pool.query('SELECT * FROM pragma_foreign_key_check')).rows).toEqual([])
}

describe('a database from before workspaces', () => {
  let pool: Pool
  afterEach(() => pool.end())

  for (const [kind, open] of [['with transactions', () => localPool(':memory:')], ['as a Durable Object', durablePool]] as const)
    test(`keeps everything, now owned by each person's workspace (${kind})`, async () => {
      pool = open()
      const old = (await readFile(join(import.meta.dir, 'fixtures/before-workspaces.sql'), 'utf8')).replace(/^--.*\n/gm, '')
      await pool.migrate('before-workspaces', old.split('\n;\n').filter((s) => s.trim()))
      for (const [u, n] of PEOPLE) {
        await insert(pool, 'user', { id: u, name: u, email: `${u}@test.invalid`, ...billing(u) })
        for (const [table, row] of rowsOf(u, n)) await insert(pool, table, row)
      }
      await new SchemaService(pool).ready()
      await check(pool)

      // A later schema change runs its statements again, but must not bring the old values back.
      await pool.query(`UPDATE lb_workspaces SET plan = 'free' WHERE id = 'ben'`)
      await pool.query(`UPDATE lb_schema_version SET value = 'something-else'`)
      await new SchemaService(pool).ready()
      expect((await pool.query(`SELECT plan FROM lb_workspaces WHERE id = 'ben'`)).rows[0].plan).toBe('free')
      await pool.query(`UPDATE lb_workspaces SET plan = 'pro' WHERE id = 'ben'`)
      await check(pool)

      // New people get a workspace from then on.
      await insert(pool, 'user', { id: 'cleo', name: 'Cleo', email: 'cleo@test.invalid' })
      expect((await pool.query(`SELECT plan FROM lb_workspaces WHERE personal_of = 'cleo'`)).rows).toEqual([{ plan: 'free' }])

      // The tables that were made again still take part in transactions.
      const db = await pool.connect()
      await db.query('BEGIN')
      await db.query('UPDATE lb_overage SET credits = 99')
      await db.query(`UPDATE lb_team_profiles SET name = 'Gone'`)
      await db.query('ROLLBACK')
      db.release()
      await check(pool)
    })
})
