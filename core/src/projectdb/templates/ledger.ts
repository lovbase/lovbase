import { z } from 'zod'
import {
  BASE_CURRENCY,
  MAX_AMOUNT_CENTS,
  MAX_RATE,
  isBalanced,
  isDay,
  isMonth,
  lastMonths,
  ledgerTables,
  planEntry,
  planOpening,
  reversePostings,
  type Account,
  type AccountKind,
  type Currency,
  type FxRate,
  type LedgerData,
  type LedgerResult,
  type PlannedPosting,
  type Posting,
  type RecordInput,
} from '../../ledger'
import type { ProjectDatabase, Row } from '../database'
import { SqlError } from '../sql'
import type { TemplateHandler } from './index'
import { all, CREATED_AT, describeTables, fail, first, insert, once, update } from './util'

// ── Ledger & Budgets ──
//
// The bookkeeping rules live in the database as well as in the command, so an app the owner later
// changes, or a query typed into the SQL console, cannot rewrite the books either:
//
// - Entries and postings are append-only (BEFORE UPDATE / DELETE triggers, plus a BEFORE INSERT
//   check that stops `INSERT OR REPLACE` from deleting a row behind the triggers' back). A mistake
//   is corrected with a reversing entry.
// - Postgres checked every entry's balance at commit with a deferred constraint trigger. SQLite has
//   no deferred triggers, so the command checks the balance before it writes (`book`), and the
//   database keeps the closest guarantee it can: postings may only be added to the newest entry,
//   and a new entry may only start once the newest one has two or more postings summing to zero.
//   Every entry but the newest is therefore balanced and closed for good. What an app-scope SQL
//   writer can still do is leave the newest entry one-sided or unbalanced; it then stays visible
//   until someone balances it with further postings, and nothing else can be booked until then
//   (commands answer `ledger_unbalanced`). An owner-scope writer can drop the triggers outright.

const cents = (column: string, zero: boolean) =>
  `CHECK (typeof(${column}) = 'integer' AND abs(${column}) <= ${MAX_AMOUNT_CENTS}${zero ? '' : ` AND ${column} <> 0`})`
const DAY = (column: string) =>
  `CHECK (${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(${column}) IS ${column})`
const NEWEST_ENTRY = `(SELECT id FROM entries ORDER BY rowid DESC LIMIT 1)`

const DDL = [
  `CREATE TABLE accounts (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    name TEXT NOT NULL, name_en TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('asset','liability','income','expense','equity')),
    currency TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
    archived BOOLEAN NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
    CHECK (kind IN ('asset','liability') OR currency = '${BASE_CURRENCY}'))`,
  `CREATE TABLE fx_rates (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    currency TEXT NOT NULL UNIQUE CHECK (currency IN ('EUR','GBP')),
    rate REAL NOT NULL CHECK (rate > 0 AND rate <= ${MAX_RATE}))`,
  `CREATE TABLE entries (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    occurred_on TEXT NOT NULL ${DAY('occurred_on')},
    kind TEXT NOT NULL CHECK (kind IN ('expense','income','transfer','opening','reversal')),
    payee TEXT DEFAULT '', memo TEXT DEFAULT '',
    reverses TEXT UNIQUE REFERENCES entries(id),
    CHECK ((kind = 'reversal') = (reverses IS NOT NULL)))`,
  `CREATE TABLE postings (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    entry_id TEXT NOT NULL REFERENCES entries(id),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    amount_cents INTEGER NOT NULL ${cents('amount_cents', false)},
    base_cents INTEGER NOT NULL ${cents('base_cents', false)},
    CHECK ((amount_cents > 0) = (base_cents > 0)))`,
  `CREATE TABLE budgets (
    id TEXT PRIMARY KEY, ${CREATED_AT},
    account_id TEXT NOT NULL REFERENCES accounts(id),
    month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(month, 6) BETWEEN '01' AND '12'),
    amount_cents INTEGER NOT NULL ${cents('amount_cents', true)} CHECK (amount_cents >= 0),
    UNIQUE (account_id, month))`,
  `CREATE INDEX postings_entry ON postings(entry_id)`,
  `CREATE INDEX postings_account ON postings(account_id)`,
  `CREATE INDEX entries_occurred_on ON entries(occurred_on)`,
  // Append-only. An upsert's DO UPDATE fires the update trigger too.
  ...['entries', 'postings'].flatMap((t) => [
    `CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END`,
    `CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END`,
  ]),
  // REPLACE deletes the conflicting row without firing delete triggers, so refuse the conflict first.
  `CREATE TRIGGER entries_append BEFORE INSERT ON entries
    WHEN EXISTS (SELECT 1 FROM entries WHERE id = NEW.id OR (NEW.reverses IS NOT NULL AND reverses = NEW.reverses))
    BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END`,
  `CREATE TRIGGER postings_append BEFORE INSERT ON postings
    WHEN EXISTS (SELECT 1 FROM postings WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END`,
  // The newest entry must balance before another one starts...
  `CREATE TRIGGER entries_previous_balanced BEFORE INSERT ON entries
    WHEN EXISTS (
      SELECT 1 FROM (SELECT id FROM entries ORDER BY rowid DESC LIMIT 1) AS newest
      WHERE (SELECT count(*) FROM postings WHERE entry_id = newest.id) < 2
         OR (SELECT coalesce(sum(base_cents), 0) FROM postings WHERE entry_id = newest.id) <> 0)
    BEGIN SELECT RAISE(ABORT, 'ledger_unbalanced'); END`,
  // ...and only the newest entry takes postings, so a balanced entry stays balanced.
  `CREATE TRIGGER postings_newest_entry BEFORE INSERT ON postings
    WHEN NEW.entry_id IS NOT ${NEWEST_ENTRY}
    BEGIN SELECT RAISE(ABORT, 'ledger_entry_closed'); END`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['accounts', '账户', { kind: ['asset', 'liability', 'income', 'expense', 'equity'], currency: ['USD', 'EUR', 'GBP'] }],
  ['fx_rates', '汇率', { currency: ['EUR', 'GBP'] }],
  ['entries', '记账凭证', { kind: ['expense', 'income', 'transfer', 'opening', 'reversal'] }],
  ['postings', '分录'],
  ['budgets', '预算'],
]

const decodeAccount = (row: Row) => ({ ...row, archived: !!row.archived }) as unknown as Account
const accountsOf = (db: ProjectDatabase) => all(db, 'SELECT * FROM accounts ORDER BY id').map(decodeAccount)
const ratesOf = (db: ProjectDatabase) => all(db, 'SELECT * FROM fx_rates') as unknown as FxRate[]

/** Writes one entry and its postings. The entry is checked here; see the note at the top. */
function book(db: ProjectDatabase, entry: Record<string, unknown>, postings: PlannedPosting[]): string {
  if (!isBalanced(postings)) fail('ledger_unbalanced')
  const id = insert(db, 'entries', entry)
  for (const p of postings) insert(db, 'postings', { ...(entry.created_at ? { created_at: entry.created_at } : {}), entry_id: id, ...p })
  return id
}

/** Domain rule failures become 400s with the rule's code, the same codes the UI translates. */
function plan<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'invalid_input')
  }
}

// ── Seed ──

/** Deterministic, so every demo and every copy starts from the same believable six months. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

function seed(db: ProjectDatabase, today: Date) {
  const at = today.toISOString()
  const accounts: Account[] = []
  const account = (name: string, name_en: string, kind: AccountKind, currency: Currency = BASE_CURRENCY) => {
    // Staggered by a millisecond so the accounts list in the order they were written here.
    const row: Account = {
      id: crypto.randomUUID(), created_at: new Date(today.getTime() + accounts.length).toISOString(),
      name, name_en, kind, currency, archived: false,
    }
    accounts.push(row)
    insert(db, 'accounts', row)
    return row
  }
  const rates = [
    { currency: 'EUR' as const, rate: 1.087 },
    { currency: 'GBP' as const, rate: 1.274 },
  ]
  for (const rate of rates) insert(db, 'fx_rates', { created_at: at, ...rate })

  const equity = account('期初余额', 'Opening balances', 'equity')
  const checking = account('工资卡', 'Everyday checking', 'asset')
  const savings = account('储蓄账户', 'Savings', 'asset')
  const eur = account('欧元账户', 'EUR account', 'asset', 'EUR')
  const gbp = account('英镑券商账户', 'GBP brokerage', 'asset', 'GBP')
  const card = account('信用卡', 'Credit card', 'liability')
  const salary = account('工资', 'Salary', 'income')
  const freelance = account('副业收入', 'Freelance', 'income')
  const interest = account('利息', 'Interest', 'income')
  const rent = account('房租', 'Rent', 'expense')
  const groceries = account('买菜', 'Groceries', 'expense')
  const dining = account('餐饮', 'Dining out', 'expense')
  const transport = account('交通', 'Transport', 'expense')
  const subscriptions = account('会员订阅', 'Subscriptions', 'expense')
  const shopping = account('购物', 'Shopping', 'expense')
  const health = account('健康', 'Health', 'expense')
  const travel = account('旅行', 'Travel', 'expense')

  const write = (occurred_on: string, kind: string, payee: string, memo: string, postings: PlannedPosting[]) =>
    book(db, { created_at: at, occurred_on, kind, payee, memo }, postings)
  // Seven months, so a demo opened early in a month still shows six full ones.
  const months = lastMonths(at.slice(0, 7), 7)
  const opened = `${months[0]}-01`
  for (const [target, opening] of [[checking, 1_236_000], [savings, 4_200_000], [eur, 320_000], [gbp, 180_000], [card, -184_000]] as const)
    write(opened, 'opening', '', 'Fictional sample data', planOpening(target, equity, opening, rates))

  const rand = random(20261103)
  const amount = (low: number, high: number) => Math.round(low + rand() * (high - low)) * 100
  const record = (input: Omit<RecordInput, 'memo'> & { memo?: string }) =>
    write(input.occurredOn, input.kind, input.payee, input.memo ?? '', planEntry({ memo: '', ...input }, accounts, rates))
  const todayDay = at.slice(0, 10)
  // What the card owes; each month's repayment clears the statement built up before it.
  let owed = 184_000
  const spend = (from: Account, to: Account, payee: string, amountCents: number, on: string, memo?: string) => {
    if (from === card) owed += amountCents
    return record({ kind: 'expense', fromAccountId: from.id, toAccountId: to.id, payee, amountCents, occurredOn: on, memo })
  }

  for (const [index, month] of months.entries()) {
    const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate()
    const ifPast = (d: number, run: (on: string) => unknown) => {
      const on = `${month}-${String(Math.min(d, last)).padStart(2, '0')}`
      if (on <= todayDay) run(on)
    }
    ifPast(1, (on) => spend(checking, rent, 'Harbour Lettings', 245_000, on))
    ifPast(10, (on) => record({ kind: 'income', fromAccountId: salary.id, toAccountId: checking.id, payee: 'Sample Tech Inc.', amountCents: 780_000, occurredOn: on }))
    ifPast(11, (on) => record({ kind: 'transfer', fromAccountId: checking.id, toAccountId: savings.id, payee: '', memo: 'Monthly savings', amountCents: 150_000, occurredOn: on }))
    ifPast(15, (on) => {
      record({ kind: 'transfer', fromAccountId: checking.id, toAccountId: card.id, payee: '', memo: 'Card repayment', amountCents: owed, occurredOn: on })
      owed = 0
    })
    ifPast(3, (on) => spend(card, subscriptions, 'Music streaming', 1_099, on))
    ifPast(7, (on) => spend(card, subscriptions, 'Cloud storage', 999, on))
    ifPast(20, (on) => spend(card, subscriptions, 'Video streaming', 1_599, on))
    ifPast(28, (on) => record({ kind: 'income', fromAccountId: interest.id, toAccountId: savings.id, payee: 'Sample Bank', amountCents: 6_500 + index * 150, occurredOn: on }))
    for (const d of [2, 9, 16, 23, 30]) ifPast(d, (on) => spend(checking, groceries, 'Fresh market', amount(40, 160), on))
    for (const d of [4, 6, 12, 14, 18, 21, 25, 27]) ifPast(d, (on) => spend(card, dining, ['Corner café', 'Ramen bar', 'Delivery'][d % 3]!, amount(12, 60), on))
    for (const d of [5, 13, 19, 26]) ifPast(d, (on) => spend(card, transport, 'Transit & rideshare', amount(10, 45), on))
    if (index % 2) ifPast(17, (on) => spend(card, shopping, 'Online store', amount(60, 400), on))
    if (index === 3) ifPast(8, (on) => spend(card, health, 'Community clinic', 32_000, on, 'Annual check-up'))
    if (index === 2 || index === 5)
      ifPast(22, (on) => record({ kind: 'income', fromAccountId: freelance.id, toAccountId: checking.id, payee: 'Design client', amountCents: index === 2 ? 480_000 : 720_000, occurredOn: on }))
    if (index === 4) {
      ifPast(2, (on) => record({ kind: 'transfer', fromAccountId: checking.id, toAccountId: eur.id, payee: '', memo: 'Currency exchange', amountCents: 300_000, toAmountCents: 276_000, occurredOn: on }))
      // Spending abroad: the card is in the base currency, so the merchant amount is already converted.
      ifPast(6, (on) => spend(card, travel, 'Lisbon hotel', 94_000, on, 'Weekend trip'))
      ifPast(7, (on) => spend(eur, travel, 'Trams & restaurants', 62_000, on, 'Paid in EUR'))
    }
  }
  for (const [target, budget] of [[rent, 245_000], [groceries, 60_000], [dining, 40_000], [transport, 15_000], [subscriptions, 4_000], [shopping, 50_000], [travel, 200_000]] as const)
    for (const month of months.slice(-3))
      insert(db, 'budgets', { created_at: at, account_id: target.id, month, amount_cents: budget })
}

// ── Commands ──

const uuid = z.string().uuid()
const day = z.string().refine(isDay)
const amount = z.number().int().min(1).max(MAX_AMOUNT_CENTS)
const text = (max: number) => z.string().trim().max(max)
export const ledgerCommand = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('record'),
    requestId: uuid,
    kind: z.enum(['expense', 'income', 'transfer']),
    occurredOn: day,
    payee: text(160),
    memo: text(500),
    fromAccountId: uuid,
    toAccountId: uuid,
    amountCents: amount,
    toAmountCents: amount.optional(),
  }),
  z.object({ action: z.literal('reverse'), requestId: uuid, entryId: uuid, occurredOn: day }),
  z.object({
    action: z.literal('save-account'),
    requestId: uuid,
    id: uuid.optional(),
    name: text(80).min(1),
    name_en: text(80),
    kind: z.enum(['asset', 'liability', 'income', 'expense']),
    currency: z.enum(['USD', 'EUR', 'GBP']),
    archived: z.boolean(),
    openingCents: z.number().int().min(-MAX_AMOUNT_CENTS).max(MAX_AMOUNT_CENTS).optional(),
    openedOn: day.optional(),
  }),
  z.object({
    action: z.literal('set-budget'),
    requestId: uuid,
    accountId: uuid,
    month: z.string().refine(isMonth),
    amountCents: z.number().int().min(0).max(MAX_AMOUNT_CENTS),
  }),
  z.object({
    action: z.literal('set-rate'),
    requestId: uuid,
    currency: z.enum(['EUR', 'GBP']),
    rate: z.number().positive().max(MAX_RATE),
  }),
])

function run(db: ProjectDatabase, input: z.infer<typeof ledgerCommand>): LedgerResult {
  switch (input.action) {
    case 'record': {
      const postings = plan(() => planEntry(input, accountsOf(db), ratesOf(db)))
      return { id: book(db, { occurred_on: input.occurredOn, kind: input.kind, payee: input.payee, memo: input.memo }, postings) }
    }
    case 'reverse': {
      const entry = first(db, 'SELECT * FROM entries WHERE id=?', [input.entryId])
      if (!entry) fail('record_unavailable')
      if (entry!.kind === 'reversal') fail('cannot_reverse_reversal')
      if (first(db, 'SELECT 1 FROM entries WHERE reverses=?', [entry!.id])) fail('already_reversed')
      const original = all(db, 'SELECT * FROM postings WHERE entry_id=?', [entry!.id]) as unknown as Posting[]
      const id = book(
        db,
        { occurred_on: input.occurredOn, kind: 'reversal', payee: entry!.payee ?? '', memo: entry!.memo ?? '', reverses: entry!.id },
        reversePostings(original),
      )
      return { id }
    }
    case 'save-account': {
      const values = { name: input.name, name_en: input.name_en || input.name, archived: input.archived }
      if (input.kind !== 'asset' && input.kind !== 'liability' && input.currency !== BASE_CURRENCY) fail('category_base_currency')
      if (input.id) {
        if (input.openingCents !== undefined) fail('invalid_input')
        const current = first(db, 'SELECT * FROM accounts WHERE id=?', [input.id])
        if (!current || current.kind === 'equity') fail('record_unavailable')
        // Changing either would change what every past posting on the account means.
        if (current!.kind !== input.kind || current!.currency !== input.currency) fail('account_locked')
        update(db, 'accounts', input.id, values)
        return { id: input.id }
      }
      const id = insert(db, 'accounts', { ...values, kind: input.kind, currency: input.currency })
      if (input.openingCents) {
        if (!input.openedOn) fail('invalid_date')
        const find = () => accountsOf(db).find((a) => a.kind === 'equity' && !a.archived)
        let equity = find()
        if (!equity) {
          insert(db, 'accounts', { name: '期初余额', name_en: 'Opening balances', kind: 'equity', currency: BASE_CURRENCY, archived: false })
          equity = find()!
        }
        const account = accountsOf(db).find((a) => a.id === id)!
        const postings = plan(() => planOpening(account, equity!, input.openingCents!, ratesOf(db)))
        book(db, { occurred_on: input.openedOn, kind: 'opening', payee: '', memo: '' }, postings)
      }
      return { id }
    }
    case 'set-budget': {
      if (first(db, 'SELECT kind FROM accounts WHERE id=?', [input.accountId])?.kind !== 'expense') fail('record_unavailable')
      if (input.amountCents === 0) all(db, 'DELETE FROM budgets WHERE account_id=? AND month=?', [input.accountId, input.month])
      else
        all(
          db,
          `INSERT INTO budgets(id,account_id,month,amount_cents) VALUES(?,?,?,?)
           ON CONFLICT (account_id,month) DO UPDATE SET amount_cents=excluded.amount_cents`,
          [crypto.randomUUID(), input.accountId, input.month, input.amountCents],
        )
      return { id: input.accountId }
    }
    case 'set-rate': {
      // Applies to entries recorded from now on; past postings keep the rate they were booked at.
      const saved = first(
        db,
        `INSERT INTO fx_rates(id,currency,rate) VALUES(?,?,?)
         ON CONFLICT (currency) DO UPDATE SET rate=excluded.rate RETURNING id`,
        [crypto.randomUUID(), input.currency, input.rate],
      )
      return { id: String(saved!.id) }
    }
  }
}

/** Trigger codes arrive inside SQLite's message (the Durable Object appends `: SQLITE_CONSTRAINT`). */
const TRIGGER_CODES = ['ledger_append_only', 'ledger_unbalanced', 'ledger_entry_closed']

export const ledger: TemplateHandler = {
  install(db, { now }) {
    for (const sql of DDL) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
  },
  read(db, { readOnly }): LedgerData {
    const data = { readOnly } as LedgerData
    for (const table of ledgerTables) {
      const rows = all(db, `SELECT * FROM "${table}" ORDER BY created_at DESC, id LIMIT 20001`)
      if (rows.length > 20000) fail('dataset_too_large')
      Object.assign(data, { [table]: table === 'accounts' ? rows.map(decodeAccount) : rows })
    }
    return data
  },
  command(db, raw) {
    const parsed = ledgerCommand.safeParse(raw)
    if (!parsed.success) fail('invalid_input')
    const input = parsed.data!
    try {
      return once(db, 'ledger', input.requestId, input, () => run(db, input))
    } catch (err) {
      if (err instanceof SqlError || !(err instanceof Error)) throw err
      const code = TRIGGER_CODES.find((c) => err.message.includes(c))
      if (code) fail(code)
      throw err
    }
  },
}
