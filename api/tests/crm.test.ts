import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crmData, crmReads, crmStatement, isClosed, stages, type CrmAction, type CrmData, type Deal } from '@lovbase/core/crm'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { TemplatesService } from '../src/modules/templates/templates.service'
import { setTemplateSource } from '../src/modules/templates/registry'

describe('Sales Pipeline CRM template on per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-crm-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const sqlApi = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, sqlApi, limits)
  const templates = new TemplatesService(pool, schema, limits, sqlApi, db)
  const users: string[] = []
  const ids = new Set<string>()
  type Ref = { id: string; owner_id: string; read_only: boolean }

  async function fixture() {
    const userId = `crm-test-${randomUUID()}`
    users.push(userId)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [userId, `${userId}@example.invalid`, new Date().toISOString()],
    )
    const created = await templates.create(userId, { templateId: 'crm', version: 1, name: 'CRM test', locale: 'en', requestId: randomUUID() })
    ids.add(created.projectId)
    const ref: Ref = { id: created.projectId, owner_id: userId, read_only: false }
    const rows = crmData(await templates.readTables(created.projectId, 'crm'))
    return { id: created.projectId, ref, data: rows }
  }
  /** What the copy's src/client.ts does: the same statements, through the workspace SQL API. */
  function client(ref: Ref) {
    return {
      read: async () => {
        const out: Record<string, unknown> = { readOnly: ref.read_only }
        for (const read of crmReads) out[read.table] = (await sqlApi.query(ref, read.sql, [], 'app')).rows
        // The data API sends these rows as JSON; the client normalises 0/1 into booleans.
        return crmData(JSON.parse(JSON.stringify(out)))
      },
      run: async (action: CrmAction) => {
        const statement = crmStatement(action)
        return (await sqlApi.query(ref, statement.sql, statement.params, 'app')).rows as { id: string }[]
      },
    }
  }
  /** The SQL console: the project's owner, one statement at a time. */
  const raw = (ref: Ref, sql: string, params: unknown[] = []) => sqlApi.query(ref, sql, params, 'owner')
  const today = () => new Date().toISOString().slice(0, 10)

  beforeAll(async () => {
    // The packaged source files are a build artefact; the CRM's own are not needed here.
    setTemplateSource(async (id) => {
      if (id === 'crm') return [{ path: 'src/template-config.ts', content: "export const defaultLocale = 'en' as const\n" }]
      const found = ['../app/public/_templates', 'app/public/_templates'].find((d) => existsSync(join(d, `${id}.json`)))
      if (!found) throw new Error(`no packaged template ${id}`)
      return JSON.parse(await readFile(join(found, `${id}.json`), 'utf8'))
    })
    await schema.ready()
  }, 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id).catch(() => {})
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('seeded pipeline is consistent with the rules the triggers enforce', async () => {
    const { data } = await fixture()
    expect(data.readOnly).toBe(false)
    expect(data.companies).toHaveLength(12)
    expect(data.contacts).toHaveLength(25)
    expect(data.deals).toHaveLength(35)
    expect(new Set(data.deals.map((d) => d.stage))).toEqual(new Set(stages))
    expect(typeof data.deals[0].amount_cents).toBe('number')
    expect(typeof data.deals[0].probability).toBe('number')
    expect(data.deal_stage_history[0].changed_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/)
    const contacts = new Map(data.contacts.map((c) => [c.id, c]))
    for (const c of data.contacts) expect(c.email).toEndWith('.example.invalid')
    for (const deal of data.deals) {
      expect(isClosed(deal.stage)).toBe(deal.closed_on !== null)
      if (deal.stage === 'won') expect(deal.probability).toBe(100)
      if (deal.stage === 'lost') expect([deal.probability, typeof deal.lost_reason]).toEqual([0, 'string'])
      else expect(deal.lost_reason).toBeNull()
      if (deal.contact_id) expect(contacts.get(deal.contact_id)?.company_id).toBe(deal.company_id)
      // History is a chain from creation to where the deal stands, in time order.
      const history = data.deal_stage_history
        .filter((h) => h.deal_id === deal.id)
        .sort((a, b) => a.changed_at.localeCompare(b.changed_at))
      expect(history[0].from_stage).toBeNull()
      expect(history[0].to_stage).toBe('lead')
      for (let i = 1; i < history.length; i++) expect(history[i].from_stage).toBe(history[i - 1].to_stage)
      expect(history[history.length - 1].to_stage).toBe(deal.stage)
      if (deal.closed_on) expect(history[history.length - 1].changed_at.slice(0, 10)).toBe(deal.closed_on)
    }
    expect(new Set(data.activities.map((a) => a.kind))).toEqual(new Set(['note', 'call', 'meeting', 'email', 'task']))
    for (const a of data.activities) expect(a.kind === 'task' || a.due_on === null).toBe(true)
    expect(data.activities.some((a) => a.kind === 'task' && !a.done)).toBe(true)
    expect(data.activities.some((a) => a.kind === 'task' && a.done)).toBe(true)
    const won = new Set(data.deals.filter((d) => d.stage === 'won').map((d) => d.closed_on!.slice(0, 7)))
    expect(won.size).toBeGreaterThanOrEqual(4)
  })

  test("the client's statements work through the SQL API, and the triggers do the bookkeeping", async () => {
    const { ref, data } = await fixture()
    const api = client(ref)
    const read = await api.read()
    // Same rows and the same shape as the gallery's readTables.
    for (const table of ['companies', 'contacts', 'deals', 'activities', 'deal_stage_history'] as const)
      expect(read[table].length).toBe(data[table].length)
    const sample = read.deals.find((d) => d.id === data.deals[0].id)!
    expect(sample.amount_cents).toBe(data.deals[0].amount_cents)
    expect(typeof sample.probability).toBe('number')

    const [company] = await api.run({ action: 'create-company', name: ' Lantern Labs ', industry: 'software', website: '', city: 'Hong Kong' })
    expect(company.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const [contact] = await api.run({ action: 'create-contact', companyId: company.id, name: 'Ana Ruiz', title: 'COO', email: 'ana@lantern.example.invalid', phone: '' })
    const [created] = await api.run({
      action: 'create-deal', stage: 'lead', companyId: company.id, contactId: contact.id, title: 'Pilot',
      amountCents: 1_200_000, probability: 30, expectedClose: '2027-01-15', owner: 'Alex Morgan',
    })
    const dealOf = async () => (await api.read()).deals.find((d) => d.id === created.id)!
    const historyOf = async () =>
      (await api.read()).deal_stage_history.filter((h) => h.deal_id === created.id).sort((a, b) => a.changed_at.localeCompare(b.changed_at))
    expect(await dealOf()).toMatchObject({ title: 'Pilot', stage: 'lead', probability: 30, closed_on: null })
    expect((await historyOf()).map((h) => [h.from_stage, h.to_stage])).toEqual([[null, 'lead']])

    // History is ordered by its millisecond timestamps: keep the moves a tick apart.
    const move = async (from: Deal['stage'], to: Deal['stage'], lostReason?: string) => {
      await Bun.sleep(3)
      return api.run({ action: 'move-deal', id: created.id, from, to, lostReason })
    }
    expect(await move('lead', 'qualified')).toHaveLength(1)
    expect(await dealOf()).toMatchObject({ stage: 'qualified', probability: 25 })
    // A stale move (the deal is no longer a lead) touches nothing; the client reports it.
    expect(await move('lead', 'proposal')).toHaveLength(0)
    await move('qualified', 'won')
    expect(await dealOf()).toMatchObject({ stage: 'won', probability: 100, closed_on: today() })
    await move('won', 'lost', 'competitor')
    expect(await dealOf()).toMatchObject({ stage: 'lost', probability: 0, lost_reason: 'competitor', closed_on: today() })
    await move('lost', 'negotiation')
    expect(await dealOf()).toMatchObject({ stage: 'negotiation', probability: 75, closed_on: null, lost_reason: null })
    expect((await historyOf()).map((h) => h.to_stage)).toEqual(['lead', 'qualified', 'won', 'lost', 'negotiation'])

    await api.run({ action: 'update-deal', id: created.id, companyId: company.id, contactId: contact.id, title: 'Pilot, phase 1', amountCents: 1_500_000, probability: 80, expectedClose: null, owner: 'Alex Morgan' })
    expect(await dealOf()).toMatchObject({ title: 'Pilot, phase 1', amount_cents: 1_500_000, probability: 80, expected_close: null })
    expect(await historyOf()).toHaveLength(5)

    const [task] = await api.run({ action: 'add-activity', dealId: created.id, kind: 'task', body: 'Send contract', dueOn: '2027-01-05' })
    const [note] = await api.run({ action: 'add-activity', dealId: created.id, kind: 'note', body: 'Met the board', dueOn: '2027-01-05' })
    await api.run({ action: 'set-activity-done', id: task.id, done: true })
    expect(await api.run({ action: 'set-activity-done', id: note.id, done: true })).toHaveLength(0)
    const activities = (await api.read()).activities
    expect(activities.find((a) => a.id === task.id)).toMatchObject({ done: true, due_on: '2027-01-05' })
    expect(activities.find((a) => a.id === note.id)).toMatchObject({ done: false, due_on: null })

    // The contact has to work at the deal's company; the rule's name reaches the client intact.
    const other = data.contacts.find((c) => c.company_id !== company.id)!
    await expect(
      api.run({ action: 'update-deal', id: created.id, companyId: company.id, contactId: other.id, title: 'x', amountCents: 1, probability: 1, expectedClose: null, owner: '' }),
    ).rejects.toThrow('crm_contact_company')
    await expect(
      api.run({ action: 'create-deal', stage: 'lead', companyId: company.id, contactId: other.id, title: 'x', amountCents: 1, probability: 1, expectedClose: null, owner: '' }),
    ).rejects.toThrow('crm_contact_company')
    // The app may not write the history table, nor the trigger's flag.
    await expect(sqlApi.query(ref, `INSERT INTO deal_stage_history(deal_id,to_stage) VALUES($1,'won')`, [created.id], 'app')).rejects.toThrow('crm_history_is_automatic')
    await expect(sqlApi.query(ref, `INSERT INTO _lovbase_crm_history_writer(k) VALUES(1)`, [], 'app')).rejects.toThrow()
  })

  test('the database rejects what the rules forbid, whoever writes it', async () => {
    const { ref, data } = await fixture()
    const deal = data.deals.find((d) => d.stage === 'proposal')!
    const won = data.deals.find((d) => d.stage === 'won')!
    const run = (sql: string, params: unknown[] = []) => raw(ref, sql, params)
    // Stage history has one author.
    await expect(run(`INSERT INTO deal_stage_history(deal_id,to_stage) VALUES($1,'won')`, [deal.id])).rejects.toThrow('crm_history_is_automatic')
    await expect(run(`UPDATE deal_stage_history SET to_stage='won' WHERE deal_id=$1`, [deal.id])).rejects.toThrow('crm_history_is_automatic')
    await expect(run(`DELETE FROM deal_stage_history WHERE deal_id=$1`, [deal.id])).rejects.toThrow('crm_history_is_automatic')
    // CHECKs: probability range, whole non-negative cents, stage names, date formats, task-only due dates.
    const insert = `INSERT INTO deals(company_id,title,stage,amount_cents,probability,expected_close) VALUES($1,'Bad',$2,$3,$4,$5)`
    for (const [stage, cents, probability, expected] of [
      ['lead', 100, 150, null],
      ['lead', -1, 10, null],
      ['lead', 1.5, 10, null],
      ['lead', 'lots', 10, null],
      ['bogus', 100, 10, null],
      ['lead', 100, 10, '2026/01/01'],
      ['lead', 100, 10, '2026-02-30'],
      ['lead', 100, 10.5, null],
    ])
      await expect(run(insert, [deal.company_id, stage, cents, probability, expected])).rejects.toThrow('constraint failed')
    await expect(run(`INSERT INTO deals(company_id,title) VALUES($1,'  ')`, [deal.company_id])).rejects.toThrow('constraint failed')
    await expect(run(`INSERT INTO activities(deal_id,kind,body,due_on) VALUES($1,'note','x','2026-01-01')`, [deal.id])).rejects.toThrow('constraint failed')
    await expect(run(`INSERT INTO activities(deal_id,kind,body) VALUES($1,'fax','x')`, [deal.id])).rejects.toThrow('constraint failed')
    await expect(run(`INSERT INTO activities(deal_id,kind,body,done) VALUES($1,'task','x',2)`, [deal.id])).rejects.toThrow('constraint failed')
    for (const email of ['not-an-email', 'a@b', 'a b@c.d', 'a@b@c.d', '@b.c', 'a@.c'])
      await expect(run(`INSERT INTO contacts(company_id,name,email) VALUES($1,'X',$2)`, [deal.company_id, email])).rejects.toThrow('constraint failed')
    await run(`INSERT INTO contacts(company_id,name,email) VALUES($1,'X','x.y@z.example')`, [deal.company_id])
    // A raw insert gets the stage default, and a closed one is stamped and pinned.
    const [fresh] = (await run(`INSERT INTO deals(company_id,title,stage) VALUES($1,'Raw','proposal') RETURNING id`, [deal.company_id])).rows
    const [closed] = (await run(`INSERT INTO deals(company_id,title,stage,probability,lost_reason) VALUES($1,'Raw','won',20,'price') RETURNING id`, [deal.company_id])).rows
    // A closed deal keeps its close date; its probability cannot drift from 100.
    await expect(run(`UPDATE deals SET closed_on=NULL WHERE id=$1`, [won.id])).rejects.toThrow('crm_closed_on_required')
    await run(`UPDATE deals SET probability=40 WHERE id=$1`, [won.id])
    await run(`UPDATE deals SET closed_on='2026-01-02' WHERE id=$1`, [won.id])
    // A raw stage change gets the same bookkeeping as the app's.
    await run(`UPDATE deals SET stage='lost', lost_reason='price' WHERE id=$1`, [deal.id])
    const after = crmData(await templates.readTables(ref.id, 'crm'))
    expect(after.deals.find((d) => d.id === won.id)).toMatchObject({ probability: 100, closed_on: '2026-01-02' })
    expect(after.deals.find((d) => d.id === fresh.id)).toMatchObject({ probability: 50, closed_on: null })
    expect(after.deals.find((d) => d.id === closed.id)).toMatchObject({ probability: 100, closed_on: today(), lost_reason: null })
    expect(after.deals.find((d) => d.id === deal.id)).toMatchObject({ stage: 'lost', probability: 0, closed_on: today(), lost_reason: 'price' })
    const chain = after.deal_stage_history.filter((h) => h.deal_id === deal.id).sort((a, b) => a.changed_at.localeCompare(b.changed_at))
    expect(chain[chain.length - 1]).toMatchObject({ from_stage: 'proposal', to_stage: 'lost' })
    expect(after.deal_stage_history.length).toBe(data.deal_stage_history.length + 3)
    // Deleting a contact drops it from its deals, rules intact.
    const withContact = after.deals.find((d) => d.contact_id && d.stage === 'won')!
    await run(`DELETE FROM contacts WHERE id=$1`, [withContact.contact_id])
    const unlinked = crmData(await templates.readTables(ref.id, 'crm')).deals.find((d) => d.id === withContact.id)!
    expect(unlinked).toMatchObject({ contact_id: null, probability: 100, closed_on: withContact.closed_on })
    // Deleting a deal takes its history and activities with it, and nothing else.
    const before = crmData(await templates.readTables(ref.id, 'crm'))
    await run(`DELETE FROM deals WHERE id=$1`, [deal.id])
    const gone = crmData(await templates.readTables(ref.id, 'crm'))
    expect(gone.deal_stage_history.some((h) => h.deal_id === deal.id)).toBe(false)
    expect(gone.activities.some((a) => a.deal_id === deal.id)).toBe(false)
    expect(gone.deals).toHaveLength(before.deals.length - 1)
    expect(gone.deal_stage_history.length).toBe(before.deal_stage_history.length - chain.length)
    // A company with deals cannot be deleted out from under them.
    await expect(run(`DELETE FROM companies WHERE id=$1`, [won.company_id])).rejects.toThrow('FOREIGN KEY')
  })

  test('the gallery demo is read-only and reads numbers', async () => {
    const demoId = await templates.ensureDemo('crm')
    expect(demoId).toBe('templatecrmv1')
    const rows = await templates.readTables(demoId, 'crm')
    const demo = crmData(rows) as CrmData
    expect(demo.readOnly).toBe(true)
    expect(demo.deals).toHaveLength(35)
    for (const d of rows.deals as Record<string, unknown>[]) {
      expect(typeof d.amount_cents).toBe('number')
      expect(typeof d.probability).toBe('number')
    }
    expect(typeof demo.deals[0].created_at).toBe('string')
    const ref: Ref = { id: demoId, owner_id: '__templates__', read_only: true }
    await expect(raw(ref, `UPDATE deals SET stage='won'`)).rejects.toThrow('read_only')
    const move = crmStatement({ action: 'move-deal', id: demo.deals[0].id, from: demo.deals[0].stage, to: 'won' })
    await expect(sqlApi.query(ref, move.sql, move.params, 'app')).rejects.toThrow('read_only')
    expect((await sqlApi.query(ref, crmReads[2].sql, [], 'app')).rows).toHaveLength(35)
  })
})
