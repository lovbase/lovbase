import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { TemplatesService } from '../src/modules/templates/templates.service'
import { defaultSla } from '../../core/src/projectdb/templates/helpdesk'
import type { DataTemplateClient } from '@lovbase/core/template-data'
import {
  actionStatements,
  clockOf,
  decodeData,
  errorCode,
  helpdeskTables,
  isBreached,
  isUnsolved,
  readStatements,
  type HelpdeskAction,
  type HelpdeskClient,
  type HelpdeskData,
  type Statement,
} from '@lovbase/core/helpdesk'

type Row = Record<string, any>
type Ref = { id: string; owner_id: string; read_only: boolean }
const byId = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id))
const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

describe('Helpdesk template on per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-helpdesk-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const projectData = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, projectData, limits)
  const templates = new TemplatesService(pool, schema, limits, projectData, db)
  const users: string[] = []
  const ids = new Set<string>()

  async function ref(id: string): Promise<Ref> {
    const row = (await pool.query('SELECT id, owner_id, read_only FROM lb_projects WHERE id=$1', [id])).rows[0]
    return { id: String(row.id), owner_id: String(row.owner_id), read_only: !!Number(row.read_only) }
  }
  async function fixture() {
    const userId = `helpdesk-test-${randomUUID()}`
    users.push(userId)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [userId, `${userId}@example.invalid`, new Date().toISOString()],
    )
    const created = await templates.create(userId, { templateId: 'helpdesk', version: 1, name: 'Helpdesk test', locale: 'en', requestId: randomUUID() })
    ids.add(created.projectId)
    const preview = (await templates.readTables(created.projectId, 'helpdesk')) as unknown as HelpdeskData
    return { id: created.projectId, preview, data: decodeData(preview) }
  }
  /**
   * The copied app's client, with the HTTP hop replaced by a JSON round trip: the same statements
   * from the domain module, through ProjectDataService in app scope, as POST /api/data/:id/sql runs them.
   */
  async function clientFor(id: string): Promise<HelpdeskClient> {
    const project = await ref(id)
    const exec = async (s: Statement) => JSON.parse(JSON.stringify((await projectData.query(project, s.sql, s.params, 'app')).rows))
    const client: HelpdeskClient = {
      async read() {
        const data = { readOnly: project.read_only } as HelpdeskData
        for (const table of helpdeskTables) Object.assign(data, { [table]: await exec(readStatements[table]) })
        return decodeData(data)
      },
      async run(action) {
        for (const s of actionStatements(action)) {
          const rows = await exec(s)
          if (s.expectRow && !rows.length) throw new Error('record_unavailable')
        }
      },
    }
    // The gallery and the copy both hand the app this shared contract.
    const shared: DataTemplateClient<HelpdeskData, HelpdeskAction> = client
    return shared
  }
  /** One raw statement through the data API, the way the SQL console and a rewritten app reach it. */
  const sql = async (id: string, text: string, params: unknown[] = []) => (await projectData.query(await ref(id), text, params, 'app')).rows as Row[]
  const one = async (id: string, text: string, params: unknown[] = []) => (await sql(id, text, params))[0]
  const ms = (iso: string) => Date.parse(iso)

  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id).catch(() => {})
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('seeded month: realistic shape, every stamp agrees with the messages', async () => {
    const { data, preview } = await fixture()
    expect(data.readOnly).toBe(false)
    expect(data.agents).toHaveLength(8)
    expect(data.customers).toHaveLength(50)
    expect(data.tickets.length).toBeGreaterThanOrEqual(100)
    expect(data.tickets.length).toBeLessThanOrEqual(140)
    for (const table of helpdeskTables) expect((data[table] as unknown[]).length).toBeLessThan(1000)
    // Integers arrive as numbers, timestamps as ISO strings, booleans as 0/1 until decoded.
    expect(typeof data.sla_policies[0].first_response_minutes).toBe('number')
    expect(preview.agents.every((a) => (a.active as unknown) === 1 || (a.active as unknown) === 0)).toBe(true)
    expect(data.sla_policies.map((p) => [p.priority, p.first_response_minutes, p.resolution_minutes]).sort()).toEqual([...defaultSla].sort())
    const isoFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
    for (const t of data.tickets)
      for (const v of [t.created_at, t.response_due_at, t.due_at, t.first_response_at, t.solved_at, t.last_activity_at])
        if (v !== null) expect(v).toMatch(isoFormat)

    const policy = new Map(data.sla_policies.map((p) => [p.priority, p]))
    const counts: number[] = []
    for (const t of data.tickets) {
      const thread = data.messages.filter((m) => m.ticket_id === t.id).sort((a, b) => a.created_at.localeCompare(b.created_at))
      counts.push(thread.length)
      expect(thread[0]?.author_kind).toBe('customer')
      const replies = thread.filter((m) => m.author_kind === 'agent')
      expect(t.first_response_at).toBe(replies[0]?.created_at ?? null)
      expect(t.last_activity_at).toBe(thread[thread.length - 1].created_at)
      expect(t.solved_at !== null).toBe(t.status === 'solved' || t.status === 'closed')
      if (t.solved_at) expect(thread.every((m) => m.author_kind !== 'customer' || m.created_at <= t.solved_at!)).toBe(true)
      if (isUnsolved(t)) expect(t.status === 'new').toBe(replies.length === 0)
      const p = policy.get(t.priority)!
      expect(ms(t.response_due_at!) - ms(t.created_at)).toBe(p.first_response_minutes * 60_000)
      expect(ms(t.due_at!) - ms(t.created_at)).toBe(p.resolution_minutes * 60_000)
      for (const m of thread) expect((m.author_kind === 'customer') === (m.agent_id === null)).toBe(true)
    }
    // Every finished conversation has 2–7 messages; only tickets nobody has answered yet have one.
    expect(Math.max(...counts)).toBeLessThanOrEqual(7)
    expect(counts.filter((n) => n >= 2).length / counts.length).toBeGreaterThan(0.85)
    expect(new Set(data.tickets.map((t) => t.status))).toEqual(new Set(['new', 'open', 'pending', 'solved', 'closed']))
    expect(new Set(data.messages.map((m) => m.author_kind))).toEqual(new Set(['customer', 'agent', 'note']))
    const now = clockOf(data)
    const breached = data.tickets.filter((t) => isBreached(t, now))
    expect(breached.length).toBeGreaterThanOrEqual(5)
    expect(breached.length / data.tickets.length).toBeLessThan(0.35)
    expect(data.tickets.filter((t) => isUnsolved(t) && isBreached(t, now)).length).toBeGreaterThan(0)
    expect(data.tickets.filter((t) => isUnsolved(t) && !t.assignee_id).length).toBeGreaterThan(0)
    expect(data.tickets.some((t) => t.channel === 'phone') && new Set(data.tickets.map((t) => t.tags)).size >= 4).toBe(true)
    // The leaver keeps his history, and nothing open is left with him.
    const inactive = data.agents.filter((a) => !a.active)
    expect(inactive.map((a) => a.name)).toEqual(['Tom Becker'])
    expect(data.tickets.some((t) => t.assignee_id === inactive[0].id && t.solved_at)).toBe(true)
    expect(data.tickets.some((t) => t.assignee_id === inactive[0].id && isUnsolved(t))).toBe(false)
  })

  test("the client's statements read the same rows through the SQL API as the preview does", async () => {
    const { id, data } = await fixture()
    const read = await (await clientFor(id)).read()
    expect(read.readOnly).toBe(false)
    expect(read.agents.every((a) => typeof a.active === 'boolean')).toBe(true)
    for (const table of helpdeskTables) expect(byId(read[table] as { id: string }[])).toEqual(byId(data[table] as { id: string }[]))
  })

  test('client actions through the SQL API: the triggers do the bookkeeping', async () => {
    const { id, data } = await fixture()
    const client = await clientFor(id)
    const [mia, priya] = ['Mia Chen', 'Priya Nair'].map((n) => data.agents.find((a) => a.name === n)!)
    const customer = data.customers[0]
    const ticketId = randomUUID()
    await client.run({ type: 'create-ticket', id: ticketId, customerId: customer.id, subject: 'Export stuck at 99%', body: 'The export never finishes.', priority: 'high', channel: 'phone', assigneeId: null, tags: 'Export, bug' })
    let read = await client.read()
    let t = read.tickets.find((x) => x.id === ticketId)!
    expect(t).toMatchObject({ status: 'new', tags: 'export,bug', first_response_at: null, assignee_id: null })
    expect(ms(t.response_due_at!) - ms(t.created_at)).toBe(60 * 60_000)
    // The opening message got an id from the column default, in UUID form.
    const opening = read.messages.find((m) => m.ticket_id === ticketId)!
    expect(opening.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

    await client.run({ type: 'reply', ticketId, agentId: mia.id, body: 'Checking the job now.', note: true })
    expect((await client.read()).tickets.find((x) => x.id === ticketId)).toMatchObject({ status: 'new', first_response_at: null })
    await client.run({ type: 'reply', ticketId, agentId: mia.id, body: 'Restarted it for you.', note: false })
    read = await client.read()
    t = read.tickets.find((x) => x.id === ticketId)!
    const reply = read.messages.find((m) => m.ticket_id === ticketId && m.author_kind === 'agent')!
    expect(t.status).toBe('open')
    expect(t.first_response_at).toBe(reply.created_at)

    await client.run({ type: 'update-ticket', ticketId, assigneeId: priya.id, priority: 'urgent', status: 'solved' })
    t = (await client.read()).tickets.find((x) => x.id === ticketId)!
    expect(t).toMatchObject({ assignee_id: priya.id, priority: 'urgent', status: 'solved' })
    expect(ms(t.response_due_at!) - ms(t.created_at)).toBe(30 * 60_000)
    expect(t.solved_at).not.toBeNull()
    await expect(client.run({ type: 'update-ticket', ticketId: randomUUID(), status: 'open' })).rejects.toThrow('record_unavailable')
    // A closed ticket refuses replies, and the error maps to the code the UI translates.
    await client.run({ type: 'update-ticket', ticketId, status: 'closed' })
    const closed = await client.run({ type: 'reply', ticketId, agentId: mia.id, body: 'One more thing', note: false }).catch((e: Error) => e)
    expect(errorCode((closed as Error).message)).toBe('helpdesk_ticket_closed')
    const reopen = await client.run({ type: 'update-ticket', ticketId, status: 'open' }).catch((e: Error) => e)
    expect(errorCode((reopen as Error).message)).toBe('helpdesk_ticket_closed')

    await client.run({ type: 'save-customer', name: 'New Person', email: 'New@Example.com', company: 'Acme', plan: 'pro' })
    read = await client.read()
    const added = read.customers.find((c) => c.email === 'new@example.com')!
    expect(added).toMatchObject({ name: 'New Person', company: 'Acme', plan: 'pro' })
    await client.run({ type: 'save-customer', id: added.id, name: 'New Person', email: 'new@example.com', company: 'Acme Ltd', plan: 'enterprise' })
    expect((await client.read()).customers.find((c) => c.id === added.id)?.plan).toBe('enterprise')
    const duplicate = await client.run({ type: 'save-customer', name: 'Copy', email: customer.email, company: '', plan: 'free' }).catch((e: Error) => e)
    expect(errorCode((duplicate as Error).message)).toBe('email_taken')
    await expect(client.run({ type: 'save-customer', id: randomUUID(), name: 'Gone', email: 'gone@example.com', company: '', plan: 'free' })).rejects.toThrow('record_unavailable')

    // A policy change moves open tickets of that priority, not finished ones.
    const open = read.tickets.find((x) => x.priority === 'normal' && isUnsolved(x))!
    const done = read.tickets.find((x) => x.priority === 'normal' && !isUnsolved(x))!
    await client.run({ type: 'set-sla', priority: 'normal', firstResponseMinutes: 120, resolutionMinutes: 2880 })
    read = await client.read()
    const moved = read.tickets.find((x) => x.id === open.id)!
    expect(ms(moved.response_due_at!) - ms(moved.created_at)).toBe(120 * 60_000)
    expect(ms(moved.due_at!) - ms(moved.created_at)).toBe(2880 * 60_000)
    expect(read.tickets.find((x) => x.id === done.id)!.due_at).toBe(done.due_at)
    expect(read.sla_policies.filter((p) => p.priority === 'normal')).toHaveLength(1)
    expect(read.sla_policies.find((p) => p.priority === 'normal')).toMatchObject({ first_response_minutes: 120, resolution_minutes: 2880 })
  })

  test('the database runs the ticket lifecycle on its own, for raw SQL', async () => {
    const { id, data } = await fixture()
    const mia = data.agents.find((a) => a.name === 'Mia Chen')!
    const customer = data.customers[0].id
    const ticket = await one(id, `INSERT INTO tickets(subject, customer_id) VALUES ('Raw SQL', $1) RETURNING id`, [customer])
    const read = () => one(id, `SELECT * FROM tickets WHERE id = $1`, [ticket.id])
    let row = await read()
    expect(row).toMatchObject({ status: 'new', priority: 'normal', channel: 'web', solved_at: null, first_response_at: null })
    expect(ms(row.response_due_at) - ms(row.created_at)).toBe(240 * 60_000)
    expect(row.last_activity_at).toBe(row.created_at)
    const say = (kind: string, agent: string | null, body = 'x') =>
      sql(id, `INSERT INTO messages(ticket_id, author_kind, agent_id, body) VALUES ($1, $2, $3, $4)`, [ticket.id, kind, agent, body])
    const status = (value: string) => sql(id, `UPDATE tickets SET status = $2 WHERE id = $1`, [ticket.id, value])

    // Raising the priority moves both targets, measured from creation.
    await sql(id, `UPDATE tickets SET priority = 'urgent' WHERE id = $1`, [ticket.id])
    row = await read()
    expect(ms(row.response_due_at) - ms(row.created_at)).toBe(30 * 60_000)
    expect(ms(row.due_at) - ms(row.created_at)).toBe(8 * 3600_000)

    // A note is activity, not a response.
    await say('note', mia.id)
    row = await read()
    expect(row).toMatchObject({ status: 'new', first_response_at: null })
    // The first agent message stamps the response and opens the ticket; later ones change neither.
    await say('agent', mia.id)
    row = await read()
    const first = row.first_response_at
    expect(row.status).toBe('open')
    await say('agent', mia.id)
    expect((await read()).first_response_at).toBe(first)

    // Waiting on the customer, until they write back.
    await status('pending')
    await say('customer', null)
    expect((await read()).status).toBe('open')
    // Solving stamps the time; a customer message reopens and clears it.
    await status('solved')
    expect((await read()).solved_at).not.toBeNull()
    await say('customer', null)
    row = await read()
    expect(row).toMatchObject({ status: 'open', solved_at: null })
    // So does an agent reopening it by hand.
    await status('solved')
    await status('pending')
    expect((await read()).solved_at).toBeNull()
    // Closing keeps the solve time and is final.
    await status('solved')
    const solved = (await read()).solved_at
    await status('closed')
    row = await read()
    expect(row.solved_at).toBe(solved)
    expect(ms(row.last_activity_at)).toBeGreaterThanOrEqual(ms(first))

    await expect(say('agent', mia.id, 'late')).rejects.toThrow('helpdesk_ticket_closed')
    await expect(status('open')).rejects.toThrow('helpdesk_ticket_closed')
    await expect(sql(id, `UPDATE tickets SET assignee_id = $2 WHERE id = $1`, [ticket.id, mia.id])).rejects.toThrow('helpdesk_ticket_closed')
    // Other columns of a closed ticket can still be corrected.
    await sql(id, `UPDATE tickets SET tags = 'raw' WHERE id = $1`, [ticket.id])
    expect((await read()).tags).toBe('raw')
  })

  test('timestamps in another format are stored in the one ISO format', async () => {
    const { id, data } = await fixture()
    const mia = data.agents.find((a) => a.name === 'Mia Chen')!
    const ticket = await one(id, `INSERT INTO tickets(subject, customer_id, priority, created_at) VALUES ('Import', $1, 'high', '2026-01-02 03:04:05') RETURNING id`, [data.customers[0].id])
    const message = await one(id, `INSERT INTO messages(ticket_id, author_kind, agent_id, body, created_at) VALUES ($1, 'agent', $2, 'hi', '2026-01-02T05:04:05+02:00') RETURNING id`, [ticket.id, mia.id])
    expect(await one(id, `SELECT created_at FROM messages WHERE id = $1`, [message.id])).toEqual({ created_at: '2026-01-02T03:04:05.000Z' })
    expect(await one(id, `SELECT created_at, response_due_at, due_at, first_response_at, last_activity_at, status FROM tickets WHERE id = $1`, [ticket.id])).toEqual({
      created_at: '2026-01-02T03:04:05.000Z',
      response_due_at: '2026-01-02T04:04:05.000Z',
      due_at: '2026-01-03T03:04:05.000Z',
      first_response_at: '2026-01-02T03:04:05.000Z',
      last_activity_at: '2026-01-02T03:04:05.000Z',
      status: 'open',
    })
    await sql(id, `UPDATE tickets SET status = 'solved', solved_at = '2026-01-02 06:00' WHERE id = $1`, [ticket.id])
    expect((await one(id, `SELECT solved_at FROM tickets WHERE id = $1`, [ticket.id])).solved_at).toBe('2026-01-02T06:00:00.000Z')
    await expect(sql(id, `UPDATE tickets SET solved_at = 'yesterday' WHERE id = $1`, [ticket.id])).rejects.toThrow('CHECK constraint failed')
  })

  test('constraints and guards reject what would corrupt the history', async () => {
    const { id, data } = await fixture()
    const mia = data.agents.find((a) => a.name === 'Mia Chen')!
    const tom = data.agents.find((a) => a.name === 'Tom Becker')!
    const open = data.tickets.find((t) => t.status === 'open')!
    const message = data.messages[0]
    const run = (text: string, params: unknown[] = []) => sql(id, text, params)
    const CHECK = 'CHECK constraint failed'
    // Notes need an agent; customer messages must not claim one.
    await expect(run(`INSERT INTO messages(ticket_id, author_kind, body) VALUES ($1, 'note', 'x')`, [open.id])).rejects.toThrow('messages_author_check')
    await expect(run(`INSERT INTO messages(ticket_id, author_kind, agent_id, body) VALUES ($1, 'customer', $2, 'x')`, [open.id, mia.id])).rejects.toThrow('messages_author_check')
    await expect(run(`INSERT INTO messages(ticket_id, author_kind, agent_id, body) VALUES ($1, 'agent', $2, '  ')`, [open.id, mia.id])).rejects.toThrow(CHECK)
    await expect(run(`INSERT INTO messages(ticket_id, author_kind, agent_id, body, created_at) VALUES ($1, 'agent', $2, 'x', $3)`, [open.id, mia.id, '2000-01-01'])).rejects.toThrow('helpdesk_message_before_ticket')
    await expect(run(`INSERT INTO messages(ticket_id, author_kind, body) VALUES ($1, 'customer', 'x')`, [randomUUID()])).rejects.toThrow('FOREIGN KEY constraint failed')
    // Messages are append-only.
    await expect(run(`UPDATE messages SET body = 'rewritten' WHERE id = $1`, [message.id])).rejects.toThrow('helpdesk_messages_append_only')
    await expect(run(`UPDATE messages SET created_at = $2 WHERE id = $1`, [message.id, '2030-01-01T00:00:00.000Z'])).rejects.toThrow('helpdesk_messages_append_only')
    // Enumerations.
    for (const [column, value] of [['status', 'archived'], ['priority', 'critical'], ['channel', 'fax']])
      await expect(run(`UPDATE tickets SET ${column} = $2 WHERE id = $1`, [open.id, value])).rejects.toThrow(CHECK)
    await expect(run(`INSERT INTO customers(name, email, plan) VALUES ('X', 'x@y.z', 'gold')`)).rejects.toThrow(CHECK)
    for (const email of ['not-an-email', 'a@b', 'a b@c.d', 'a@b@c.d', '@b.c'])
      await expect(run(`INSERT INTO customers(name, email) VALUES ('X', $1)`, [email])).rejects.toThrow('customers_email_format')
    await expect(run(`INSERT INTO agents(name, email, team) VALUES ('X', 'x@y.z', 'sales')`)).rejects.toThrow(CHECK)
    await expect(run(`UPDATE sla_policies SET resolution_minutes = 1 WHERE priority = 'low'`)).rejects.toThrow(CHECK)
    await expect(run(`UPDATE sla_policies SET first_response_minutes = 1.5 WHERE priority = 'low'`)).rejects.toThrow(CHECK)
    // Derived columns belong to the triggers.
    await expect(run(`UPDATE tickets SET first_response_at = ${NOW} WHERE id = $1`, [open.id])).rejects.toThrow('helpdesk_first_response_derived')
    await expect(run(`INSERT INTO tickets(subject, customer_id, first_response_at) VALUES ('x', $1, ${NOW})`, [open.customer_id])).rejects.toThrow('helpdesk_first_response_derived')
    expect(await run(`UPDATE tickets SET solved_at = ${NOW} WHERE id = $1`, [open.id])).toBeDefined()
    expect((await one(id, `SELECT solved_at FROM tickets WHERE id = $1`, [open.id])).solved_at).toBeNull()
    // Lifecycle shortcuts.
    await expect(run(`UPDATE tickets SET status = 'closed' WHERE id = $1`, [open.id])).rejects.toThrow('helpdesk_close_unsolved')
    await expect(run(`INSERT INTO tickets(subject, customer_id, status) VALUES ('x', $1, 'closed')`, [open.customer_id])).rejects.toThrow('helpdesk_close_unsolved')
    await expect(run(`UPDATE tickets SET assignee_id = $2 WHERE id = $1`, [open.id, tom.id])).rejects.toThrow('helpdesk_agent_inactive')
    await expect(run(`INSERT INTO tickets(subject, customer_id, assignee_id) VALUES ('x', $1, $2)`, [open.customer_id, tom.id])).rejects.toThrow('helpdesk_agent_inactive')
    await expect(run(`INSERT INTO tickets(subject, customer_id) VALUES ('  ', $1)`, [open.customer_id])).rejects.toThrow(CHECK)
    // The codes the UI translates survive the trip.
    const caught = await run(`UPDATE tickets SET status = 'closed' WHERE id = $1`, [open.id]).catch((e: Error) => e)
    expect(errorCode((caught as Error).message)).toBe('helpdesk_close_unsolved')
    const invalid = await run(`UPDATE tickets SET channel = 'fax' WHERE id = $1`, [open.id]).catch((e: Error) => e)
    expect(errorCode((invalid as Error).message)).toBe('invalid_input')
    // Nothing above left a trace.
    const after = await (await clientFor(id)).read()
    expect(after.messages).toHaveLength(data.messages.length)
    expect(after.tickets.find((t) => t.id === open.id)).toEqual(open)
  })

  test('the gallery demo is read-only and the preview gets numbers', async () => {
    const demoId = await templates.ensureDemo('helpdesk')
    const demo = decodeData((await templates.readTables(demoId, 'helpdesk')) as unknown as HelpdeskData)
    expect(demo.readOnly).toBe(true)
    expect(demo.tickets.length).toBeGreaterThan(100)
    for (const p of demo.sla_policies) {
      expect(typeof p.first_response_minutes).toBe('number')
      expect(typeof p.resolution_minutes).toBe('number')
    }
    const open = demo.tickets.find((t) => isUnsolved(t))!
    const agent = demo.agents[0]
    await expect(sql(demoId, `INSERT INTO messages(ticket_id, author_kind, agent_id, body) VALUES ($1, 'agent', $2, 'x')`, [open.id, agent.id])).rejects.toThrow('read_only')
    const client = await clientFor(demoId)
    expect((await client.read()).readOnly).toBe(true)
    await expect(client.run({ type: 'update-ticket', ticketId: open.id, status: 'solved' })).rejects.toThrow('read_only')
    expect((await templates.readTables(demoId, 'helpdesk')).tickets).toEqual(demo.tickets)
  })
})
