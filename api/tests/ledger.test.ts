import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isBalanced } from '@lovbase/core/ledger'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { TemplatesService } from '../src/modules/templates/templates.service'
import { LedgerService } from '../src/modules/templates/ledger.service'

describe('Ledger template books on per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-ledger-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const templates = new TemplatesService(pool, schema, limits, data, db)
  const service = new LedgerService(pool, schema, data)
  const users: string[] = []
  const ids = new Set<string>()
  async function fixture() {
    const userId = `ledger-test-${randomUUID()}`
    users.push(userId)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [userId, `${userId}@example.invalid`, new Date().toISOString()],
    )
    const created = await templates.create(userId, {
      templateId: 'ledger',
      version: 1,
      name: 'Ledger test',
      locale: 'zh',
      requestId: randomUUID(),
    })
    ids.add(created.projectId)
    const state = await service.read(created.projectId)
    const find = (name: string) => state.accounts.find((a) => a.name_en === name)!
    return { id: created.projectId, data: state, find }
  }
  const command = (id: string, input: Record<string, unknown>) =>
    service.command(id, { requestId: randomUUID(), ...input })
  // Runs the way the SQL console and data API reach the project: app scope, one atomic batch.
  const asApp = async (id: string, statements: { sql: string; params?: unknown[] }[]) =>
    data.batch({ id, owner_id: users[0]!, read_only: false }, statements, 'app')
  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id).catch(() => {})
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('seeded books balance entry by entry and include every kind of activity', async () => {
    const { data: state } = await fixture()
    expect(state.readOnly).toBe(false)
    expect(state.accounts.length).toBeGreaterThan(15)
    expect(state.accounts[0]!.archived).toBe(false)
    expect(state.entries.length).toBeGreaterThan(60)
    expect(typeof state.postings[0]!.amount_cents).toBe('number')
    expect(typeof state.fx_rates[0]!.rate).toBe('number')
    for (const entry of state.entries)
      expect(isBalanced(state.postings.filter((p) => p.entry_id === entry.id))).toBe(true)
    expect(new Set(state.entries.map((e) => e.kind))).toEqual(new Set(['opening', 'expense', 'income', 'transfer']))
    expect(state.budgets.length).toBeGreaterThan(0)
  })

  test('records, retries and reverses without double booking', async () => {
    const { id, find } = await fixture()
    const input = {
      action: 'record',
      requestId: randomUUID(),
      kind: 'expense',
      occurredOn: '2026-10-20',
      payee: 'Bakery',
      memo: '',
      fromAccountId: find('EUR account').id,
      toAccountId: find('Dining out').id,
      amountCents: 10_000,
    }
    const [a, b] = await Promise.all([service.command(id, input), service.command(id, input)])
    expect(a).toEqual(b)
    let state = await service.read(id)
    const legs = state.postings.filter((p) => p.entry_id === a.id).sort((x, y) => x.amount_cents - y.amount_cents)
    expect(legs.map((p) => [p.amount_cents, p.base_cents])).toEqual([[-10_000, -10_870], [10_870, 10_870]])
    await expect(service.command(id, { ...input, amountCents: 1 })).rejects.toThrow('request_conflict')
    const reversal = await command(id, { action: 'reverse', entryId: a.id, occurredOn: '2026-10-21' })
    await expect(command(id, { action: 'reverse', entryId: a.id, occurredOn: '2026-10-21' })).rejects.toThrow('already_reversed')
    await expect(command(id, { action: 'reverse', entryId: reversal.id, occurredOn: '2026-10-21' })).rejects.toThrow('cannot_reverse_reversal')
    state = await service.read(id)
    const net = state.postings.filter((p) => p.entry_id === a.id || p.entry_id === reversal.id).reduce((s, p) => s + p.amount_cents, 0)
    expect(net).toBe(0)
    expect(state.entries.find((e) => e.id === reversal.id)?.reverses).toBe(a.id)
  })

  test('server re-plans from stored rates and rejects nonsense', async () => {
    const { id, find } = await fixture()
    await command(id, { action: 'set-rate', currency: 'EUR', rate: 0.5 })
    const { id: entry } = await command(id, {
      action: 'record', kind: 'expense', occurredOn: '2026-10-20', payee: '', memo: '',
      fromAccountId: find('EUR account').id, toAccountId: find('Groceries').id, amountCents: 1_000,
      base_cents: 1,
    })
    const state = await service.read(id)
    expect(state.postings.find((p) => p.entry_id === entry && p.amount_cents > 0)?.base_cents).toBe(500)
    const base = { action: 'record', kind: 'expense', occurredOn: '2026-10-20', payee: '', memo: '', amountCents: 100 }
    await expect(command(id, { ...base, fromAccountId: find('Salary').id, toAccountId: find('Groceries').id })).rejects.toMatchObject({ message: 'invalid_accounts', status: 400 })
    await expect(command(id, { ...base, fromAccountId: find('Savings').id, toAccountId: find('Savings').id })).rejects.toThrow('same_account')
    await expect(command(id, { ...base, amountCents: -5, fromAccountId: find('Savings').id, toAccountId: find('Groceries').id })).rejects.toThrow('invalid_input')
    expect((await service.read(id)).entries).toHaveLength(state.entries.length)
  })

  test('accounts: opening balance, locked type and currency, USD-only categories', async () => {
    const { id, find } = await fixture()
    const { id: wallet } = await command(id, {
      action: 'save-account', name: '英镑现金', name_en: 'GBP cash', kind: 'asset', currency: 'GBP',
      archived: false, openingCents: 20_000, openedOn: '2026-10-01',
    })
    const state = await service.read(id)
    const legs = state.postings.filter((p) => p.account_id === wallet)
    expect(legs.map((p) => [p.amount_cents, p.base_cents])).toEqual([[20_000, 25_480]])
    await expect(
      command(id, { action: 'save-account', id: wallet, name: 'x', name_en: '', kind: 'asset', currency: 'EUR', archived: false }),
    ).rejects.toThrow('account_locked')
    await expect(
      command(id, { action: 'save-account', name: 'Fees', name_en: '', kind: 'expense', currency: 'GBP', archived: false }),
    ).rejects.toThrow('category_base_currency')
    await command(id, { action: 'save-account', id: find('Shopping').id, name: '购物', name_en: 'Shopping', kind: 'expense', currency: 'USD', archived: true })
    expect((await service.read(id)).accounts.find((a) => a.id === find('Shopping').id)?.archived).toBe(true)
    await expect(
      command(id, { action: 'record', kind: 'expense', occurredOn: '2026-10-20', payee: '', memo: '', fromAccountId: find('Savings').id, toAccountId: find('Shopping').id, amountCents: 100 }),
    ).rejects.toThrow('account_unavailable')
  })

  test('budgets upsert per month and zero removes them', async () => {
    const { id, find } = await fixture()
    const accountId = find('Health').id
    await command(id, { action: 'set-budget', accountId, month: '2027-01', amountCents: 50_000 })
    await command(id, { action: 'set-budget', accountId, month: '2027-01', amountCents: 60_000 })
    let rows = (await service.read(id)).budgets.filter((b) => b.account_id === accountId && b.month === '2027-01')
    expect(rows.map((b) => b.amount_cents)).toEqual([60_000])
    await command(id, { action: 'set-budget', accountId, month: '2027-01', amountCents: 0 })
    rows = (await service.read(id)).budgets.filter((b) => b.account_id === accountId && b.month === '2027-01')
    expect(rows).toHaveLength(0)
    await expect(command(id, { action: 'set-budget', accountId: find('Salary').id, month: '2027-01', amountCents: 1 })).rejects.toThrow('record_unavailable')
    await expect(command(id, { action: 'set-budget', accountId, month: '2027-13', amountCents: 1 })).rejects.toThrow('invalid_input')
  })

  test('the database itself keeps the books append-only and past entries balanced', async () => {
    const { id, data: state, find } = await fixture()
    const entry = state.entries[0]!
    const posting = { sql: 'INSERT INTO postings(id,entry_id,account_id,amount_cents,base_cents) VALUES($1,$2,$3,$4,$4)' }
    await expect(asApp(id, [{ sql: 'DELETE FROM postings WHERE entry_id=$1', params: [entry.id] }])).rejects.toThrow('ledger_append_only')
    await expect(asApp(id, [{ sql: `UPDATE entries SET memo='x' WHERE id=$1`, params: [entry.id] }])).rejects.toThrow('ledger_append_only')
    // A balanced entry is closed: no further postings can unbalance it.
    await expect(asApp(id, [{ ...posting, params: [randomUUID(), state.entries.at(-1)!.id, find('Groceries').id, 100] }])).rejects.toThrow('ledger_entry_closed')
    // A balanced pair written by hand is accepted: the rules, not the service, are the boundary.
    const handwritten = randomUUID()
    await asApp(id, [
      { sql: `INSERT INTO entries(id,occurred_on,kind) VALUES($1,'2026-10-01','expense')`, params: [handwritten] },
      { ...posting, params: [randomUUID(), handwritten, find('Savings').id, -100] },
      { ...posting, params: [randomUUID(), handwritten, find('Groceries').id, 100] },
    ])
    // REPLACE would delete an old posting without firing the delete trigger.
    await expect(
      asApp(id, [{ ...posting, sql: posting.sql.replace('INSERT', 'INSERT OR REPLACE'), params: [state.postings[0]!.id, handwritten, find('Groceries').id, 1] }]),
    ).rejects.toThrow('ledger_append_only')
    // SQLite cannot defer a check to commit, so a one-sided newest entry is written; the next entry,
    // from the SQL API or a command alike, is refused until it balances.
    const onesided = randomUUID()
    await asApp(id, [
      { sql: `INSERT INTO entries(id,occurred_on,kind) VALUES($1,'2026-10-02','expense')`, params: [onesided] },
      { ...posting, params: [randomUUID(), onesided, find('Groceries').id, 100] },
    ])
    await expect(asApp(id, [{ sql: `INSERT INTO entries(id,occurred_on,kind) VALUES($1,'2026-10-03','expense')`, params: [randomUUID()] }])).rejects.toThrow('ledger_unbalanced')
    const record = { action: 'record', kind: 'expense', occurredOn: '2026-10-20', payee: '', memo: '', fromAccountId: find('Savings').id, toAccountId: find('Groceries').id, amountCents: 100 }
    await expect(command(id, record)).rejects.toMatchObject({ message: 'ledger_unbalanced', status: 400 })
    await asApp(id, [{ ...posting, params: [randomUUID(), onesided, find('Savings').id, -100] }])
    await command(id, record)
    await expect(
      asApp(id, [{ sql: `INSERT INTO accounts(id,name,kind,currency) VALUES($1,'Fees','expense','GBP')`, params: [randomUUID()] }]),
    ).rejects.toThrow()
    await expect(
      asApp(id, [{ sql: `INSERT INTO entries(id,occurred_on,kind) VALUES($1,'2026-02-30','expense')`, params: [randomUUID()] }]),
    ).rejects.toThrow()
    expect((await service.read(id)).entries).toHaveLength(state.entries.length + 3)
  })

  test('the gallery demo is read-only', async () => {
    const demoId = await templates.ensureDemo('ledger')
    const demo = await service.read(demoId)
    expect(demo.readOnly).toBe(true)
    expect(demo.entries.length).toBeGreaterThan(60)
    await expect(command(demoId, { action: 'set-rate', currency: 'EUR', rate: 1 })).rejects.toThrow('read_only')
    await expect(
      data.query({ id: demoId, owner_id: 'demo', read_only: true }, `INSERT INTO fx_rates(id,currency,rate) VALUES('x','GBP',1)`, [], 'app'),
    ).rejects.toThrow('read_only')
    await expect(service.read('notaledger1')).rejects.toThrow('ledger_not_found')
  })
})
