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
import {
  bookingData,
  bookingTables,
  errorKey,
  findConflict,
  readStatements,
  statementFor,
  type BookingAction,
} from '@lovbase/core/booking'

describe('Bookings template on the project SQLite database', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-booking-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const templates = new TemplatesService(pool, schema, limits, data, db)
  const users: string[] = []
  const ids = new Set<string>()
  // Far enough ahead that the seed has nothing there; times are Shanghai business hours, written
  // with an offset so the triggers' normalisation is exercised too.
  const day = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10)
  const at = (time: string) => `${day}T${time}:00+08:00`
  const iso = (time: string) => new Date(at(time)).toISOString()

  async function fixture() {
    const userId = `booking-test-${randomUUID()}`
    users.push(userId)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [userId, `${userId}@example.invalid`, new Date().toISOString()],
    )
    const created = await templates.create(userId, { templateId: 'booking', version: 1, name: 'Bookings test', locale: 'en', requestId: randomUUID() })
    ids.add(created.projectId)
    const ref = { id: created.projectId, owner_id: userId, read_only: false }
    const rows = bookingData(await templates.readTables(created.projectId, 'booking'))
    const resource = (name: string) => rows.resources.find((r) => r.name_en === name)!.id
    const service = (name: string) => rows.services.find((s) => s.name_en === name)!
    return { id: created.projectId, ref, data: rows, resource, service, customer: rows.customers[0].id }
  }
  type Ref = { id: string; owner_id: string; read_only: boolean }
  // Raw SQL in app scope: what a rewritten copy or the data API can send.
  const exec = (ref: Ref, sql: string, params: unknown[] = []) => data.query(ref, sql, params, 'app')
  const insertBooking = async (ref: Ref, values: { resource: string; service: string; customer: string; from: string; to?: string; status?: string }) => {
    const id = randomUUID()
    await exec(
      ref,
      `INSERT INTO bookings(id,resource_id,service_id,customer_id,starts_at,ends_at,status) VALUES($1,$2,$3,$4,$5,$6,coalesce($7,'confirmed'))`,
      [id, values.resource, values.service, values.customer, at(values.from), values.to ? at(values.to) : null, values.status ?? null],
    )
    return (await exec(ref, 'SELECT id, starts_at, ends_at, price_cents FROM bookings WHERE id=$1', [id])).rows[0]!
  }
  // What the copied app does: the statement from domain.ts, through the SQL API.
  const run = (ref: Ref, action: BookingAction) => {
    const statement = statementFor(action)
    return exec(ref, statement.sql, statement.params)
  }
  async function read(ref: Ref) {
    const out: Record<string, unknown> = { readOnly: ref.read_only }
    for (const table of bookingTables) out[table] = (await exec(ref, readStatements[table])).rows
    return bookingData(out)
  }

  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id).catch(() => {})
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('the seed is a believable studio: six weeks of bookings, none overlapping', async () => {
    const { data } = await fixture()
    expect(data.readOnly).toBe(false)
    expect(data.resources).toHaveLength(4)
    expect(data.resources.every((r) => r.active === true)).toBe(true)
    expect(data.services.length).toBeGreaterThanOrEqual(6)
    expect(data.services.filter((s) => !s.active)).toHaveLength(1)
    expect(data.customers.length).toBeGreaterThanOrEqual(40)
    expect(data.opening_hours.map((h) => h.weekday).sort()).toEqual([1, 2, 3, 4, 5, 6])
    expect(data.bookings.length).toBeGreaterThan(300)
    expect(data.bookings.length).toBeLessThan(1000)
    expect(new Set(data.bookings.map((b) => b.status))).toEqual(new Set(['confirmed', 'completed', 'cancelled', 'no_show']))
    const now = Date.now()
    expect(data.bookings.some((b) => Date.parse(b.starts_at) > now + 7 * 86_400_000)).toBe(true)
    expect(data.bookings.some((b) => Date.parse(b.starts_at) < now - 21 * 86_400_000)).toBe(true)
    const services = new Map(data.services.map((s) => [s.id, s]))
    for (const b of data.bookings) {
      // The trigger filled in the end and the price from the service.
      const s = services.get(b.service_id)!
      expect(Date.parse(b.ends_at) - Date.parse(b.starts_at)).toBe(s.duration_min * 60_000)
      expect(b.price_cents).toBe(s.price_cents)
      expect(findConflict(data.bookings, b)).toBeUndefined()
      // Inside the studio's Shanghai opening hours.
      const local = new Date(Date.parse(b.starts_at) + 8 * 3_600_000)
      const hours = data.opening_hours.find((h) => h.weekday === local.getUTCDay())!
      expect(local.toISOString().slice(11, 16) >= hours.opens).toBe(true)
      expect(new Date(Date.parse(b.ends_at) + 8 * 3_600_000).toISOString().slice(11, 16) <= hours.closes).toBe(true)
    }
    // Past bookings are settled; nothing in the future is.
    expect(data.bookings.filter((b) => Date.parse(b.ends_at) > now && b.status !== 'confirmed' && b.status !== 'cancelled')).toHaveLength(0)
  })

  test('readTables hands the preview numbers and ISO strings, the same rows the client reads', async () => {
    const { id, ref } = await fixture()
    const raw = (await templates.readTables(id, 'booking')) as unknown as Record<string, Record<string, unknown>[]>
    expect(typeof raw.services[0].duration_min).toBe('number')
    expect(typeof raw.services[0].price_cents).toBe('number')
    expect(typeof raw.bookings[0].price_cents).toBe('number')
    expect(typeof raw.opening_hours[0].weekday).toBe('number')
    expect(raw.bookings[0].starts_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(raw.bookings[0].ends_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    const preview = bookingData(raw)
    const client = await read(ref)
    for (const table of bookingTables) {
      const byId = (rows: { id: string }[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id))
      expect(byId(client[table])).toEqual(byId(preview[table] as { id: string }[]) as never)
    }
  })

  test("the client's statements work through the SQL API, and the database maps a clash to booking_overlap", async () => {
    const { ref, resource, service } = await fixture()
    const lin = resource('Dr. Lin')
    const assessment = service('Initial assessment')
    const customer = randomUUID()
    await run(ref, { type: 'save-customer', id: customer, name: ' Ada Lovelace ', phone: '+44 20 0000 0000', email: 'ada@example.com', notes: '' })
    const first = randomUUID()
    const book = { type: 'book' as const, id: first, resourceId: lin, serviceId: assessment.id, customerId: customer, startsAt: at('10:00'), notes: 'First visit' }
    expect((await run(ref, book)).rowCount).toBe(1)
    // A retry after a lost response is a no-op, not a clash and not a second row.
    expect((await run(ref, book)).rowCount).toBe(0)
    const clash = { ...book, id: randomUUID(), startsAt: at('10:30') }
    const error = await run(ref, clash).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('booking_overlap')
    expect((error as { status?: number }).status).toBe(400)
    expect(errorKey((error as Error).message)).toBe('booking_overlap')
    await run(ref, { type: 'set-status', id: first, status: 'cancelled' })
    await run(ref, clash)
    // Moving the cancelled one back onto its old slot is now refused.
    await expect(run(ref, { type: 'set-status', id: first, status: 'confirmed' })).rejects.toThrow('booking_overlap')
    await run(ref, { type: 'edit-booking', id: first, resourceId: resource('Marco Ruiz'), serviceId: service('Myofascial release').id, startsAt: at('10:00'), notes: '' })
    await run(ref, { type: 'set-status', id: first, status: 'confirmed' })
    await run(ref, { type: 'set-status', id: first, status: 'completed' })
    await run(ref, { type: 'save-service', id: assessment.id, name: assessment.name, name_en: assessment.name_en, durationMin: 75, priceCents: 20_000, active: true })
    await run(ref, { type: 'save-resource', id: randomUUID(), name: '理疗三室', name_en: 'Treatment room 3', kind: 'room', color: '#4F8DB8', active: true })
    await run(ref, { type: 'set-hours', weekday: 0, opens: '10:00', closes: '16:00' })
    await run(ref, { type: 'set-hours', weekday: 0, opens: '11:00', closes: '15:00' })
    await run(ref, { type: 'close-day', weekday: 6 })

    const after = await read(ref)
    const moved = after.bookings.find((b) => b.id === first)!
    // The edit recomputed the end from the new service and took its price.
    expect([moved.status, moved.starts_at, moved.ends_at, moved.price_cents]).toEqual(['completed', iso('10:00'), iso('10:30'), 7_000])
    const second = after.bookings.find((b) => b.id === clash.id)!
    expect([second.starts_at, second.ends_at]).toEqual([iso('10:30'), iso('11:30')])
    expect(second.price_cents).toBe(18_000) // booked before the price rise
    // An edit that keeps the service keeps the booked price.
    await run(ref, { type: 'edit-booking', id: clash.id, resourceId: lin, serviceId: assessment.id, startsAt: at('12:00'), notes: '' })
    const kept = (await read(ref)).bookings.find((b) => b.id === clash.id)!
    expect([kept.ends_at, kept.price_cents]).toEqual([iso('13:15'), 18_000])
    expect(after.customers.find((c) => c.id === customer)?.name).toBe('Ada Lovelace')
    expect(after.services.find((s) => s.id === assessment.id)).toMatchObject({ duration_min: 75, price_cents: 20_000, active: true })
    expect(after.resources.find((r) => r.name_en === 'Treatment room 3')).toMatchObject({ color: '#4f8db8', active: true })
    expect(after.opening_hours.map((h) => [h.weekday, h.opens, h.closes])).toEqual([
      [0, '11:00', '15:00'], [1, '09:00', '19:00'], [2, '09:00', '19:00'], [3, '09:00', '19:00'], [4, '09:00', '19:00'], [5, '09:00', '19:00'],
    ])
    expect(after.opening_hours[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test('raw SQL cannot double-book; adjacent, other-resource and cancelled bookings are fine', async () => {
    const { ref, resource, service, customer } = await fixture()
    const lin = resource('Dr. Lin')
    const s = service('Follow-up treatment').id
    const first = await insertBooking(ref, { resource: lin, service: s, customer, from: '14:00' })
    expect([first.starts_at, first.ends_at, first.price_cents]).toEqual([iso('14:00'), iso('14:45'), 12_000])
    for (const [from, to] of [['14:00', '14:45'], ['13:30', '14:01'], ['14:44', '15:30'], ['13:00', '16:00'], ['14:10', '14:20']])
      await expect(insertBooking(ref, { resource: lin, service: s, customer, from, to })).rejects.toThrow('booking_overlap')
    await insertBooking(ref, { resource: lin, service: s, customer, from: '13:15', to: '14:00' })
    await insertBooking(ref, { resource: lin, service: s, customer, from: '14:45' })
    await insertBooking(ref, { resource: resource('Zoe Zhou'), service: s, customer, from: '14:00' })
    // A cancelled booking neither blocks nor is blocked.
    await insertBooking(ref, { resource: lin, service: s, customer, from: '14:00', status: 'cancelled' })
    await exec(ref, `UPDATE bookings SET status='cancelled' WHERE id=$1`, [first.id])
    const again = await insertBooking(ref, { resource: lin, service: s, customer, from: '14:00' })
    // Moving into someone else's slot is an overlap too, whatever form the times are written in.
    await expect(exec(ref, `UPDATE bookings SET starts_at=$2, ends_at=$3 WHERE id=$1`, [again.id, at('13:30'), at('14:15')])).rejects.toThrow('booking_overlap')
    await expect(exec(ref, `UPDATE bookings SET starts_at=$2, ends_at=$3 WHERE id=$1`, [again.id, iso('13:30'), iso('14:15')])).rejects.toThrow('booking_overlap')
    // A failed write leaves the row as it was.
    expect((await exec(ref, 'SELECT starts_at, ends_at FROM bookings WHERE id=$1', [again.id])).rows[0]).toEqual({ starts_at: iso('14:00'), ends_at: iso('14:45') })
    // Checking out or adding a note never clashes with itself.
    await exec(ref, `UPDATE bookings SET status='completed', notes='done' WHERE id=$1`, [again.id])
  })

  test('concurrent writers for one slot: exactly one wins', async () => {
    const { ref, resource, service, customer } = await fixture()
    const lin = resource('Dr. Lin')
    const s = service('Initial assessment').id
    for (const from of ['09:00', '11:00', '13:00', '15:00']) {
      const attempt = () =>
        exec(ref, 'INSERT INTO bookings(resource_id,service_id,customer_id,starts_at) VALUES($1,$2,$3,$4)', [lin, s, customer, at(from)]).then(
          () => 'committed',
          (e: Error) => e.message,
        )
      const results = await Promise.all([attempt(), attempt(), attempt()])
      expect(results.filter((r) => r === 'committed')).toHaveLength(1)
      expect(results.filter((r) => r === 'booking_overlap')).toHaveLength(2)
    }
    const rows = await exec(ref, 'SELECT count(*) AS n FROM bookings WHERE resource_id=$1 AND starts_at >= $2 AND starts_at < $3', [lin, iso('00:00'), iso('23:59')])
    expect(rows.rows[0]!.n).toBe(4)
  })

  test('constraints reject impossible rows', async () => {
    const { ref, resource, service, customer } = await fixture()
    const lin = resource('Dr. Lin')
    const s = service('Follow-up treatment').id
    await expect(insertBooking(ref, { resource: lin, service: s, customer, from: '10:00', to: '09:00' })).rejects.toThrow('bookings_positive_length')
    await expect(insertBooking(ref, { resource: lin, service: s, customer, from: '10:00', to: '10:00' })).rejects.toThrow('bookings_positive_length')
    await expect(insertBooking(ref, { resource: lin, service: s, customer, from: '00:00', to: '13:00' })).rejects.toThrow('bookings_max_length')
    await expect(insertBooking(ref, { resource: lin, service: s, customer, from: '10:00', status: 'maybe' })).rejects.toThrow('CHECK constraint')
    await expect(exec(ref, 'INSERT INTO bookings(resource_id,service_id,customer_id,starts_at) VALUES($1,$2,$3,$4)', [lin, s, customer, 'soon'])).rejects.toThrow('CHECK constraint')
    await expect(insertBooking(ref, { resource: lin, service: randomUUID(), customer, from: '10:00' })).rejects.toThrow()
    const rejects = (statement: string, params: unknown[] = []) => expect(exec(ref, statement, params)).rejects.toThrow()
    await rejects(`INSERT INTO services(id,name,duration_min,price_cents) VALUES('x1','x',47,100)`)
    await rejects(`INSERT INTO services(id,name,duration_min,price_cents) VALUES('x2','x',600,100)`)
    await rejects(`INSERT INTO services(id,name,duration_min,price_cents) VALUES('x3','x',30,100.5)`)
    await rejects(`INSERT INTO services(id,name,duration_min,price_cents) VALUES('x4','x',30,-1)`)
    await rejects(`INSERT INTO services(id,name,duration_min,price_cents) VALUES('x5','  ',30,100)`)
    await rejects(`INSERT INTO resources(id,name,kind,color) VALUES('x6','x','robot','#aabbcc')`)
    await rejects(`INSERT INTO resources(id,name,kind,color) VALUES('x7','x','room','teal')`)
    await rejects(`INSERT INTO opening_hours(weekday,opens,closes) VALUES(0,'18:00','09:00')`)
    await rejects(`INSERT INTO opening_hours(weekday,opens,closes) VALUES(7,'09:00','18:00')`)
    await rejects(`INSERT INTO opening_hours(weekday,opens,closes) VALUES(0,'9:00','18:00')`)
    await rejects(`INSERT INTO opening_hours(weekday,opens,closes) VALUES(0,'09:00','24:00')`)
    await rejects(`INSERT INTO opening_hours(weekday,opens,closes) VALUES(1,'09:00','18:00')`) // one row per weekday
    await rejects(`INSERT INTO customers(id,name) VALUES('x8','')`)
    await exec(ref, `INSERT INTO services(id,name,duration_min,price_cents) VALUES('ok','x',30,100.0)`) // a whole number is fine
    // Deactivated resources and services take no new bookings, but their history stays editable.
    await exec(ref, 'UPDATE resources SET active=$2 WHERE id=$1', [lin, false])
    await expect(insertBooking(ref, { resource: lin, service: s, customer, from: '10:00' })).rejects.toThrow('resource_inactive')
    await exec(ref, 'UPDATE services SET active=$2 WHERE id=$1', [s, false])
    await expect(insertBooking(ref, { resource: resource('Zoe Zhou'), service: s, customer, from: '10:00' })).rejects.toThrow('service_inactive')
    await exec(ref, `UPDATE bookings SET notes='still editable' WHERE resource_id=$1`, [lin])
    // A booking still points at a customer: they cannot be deleted from under it.
    const error = await exec(ref, 'DELETE FROM customers WHERE id=$1', [customer]).catch((e: Error) => e)
    expect(errorKey((error as Error).message)).toBe('record_unavailable')
  })

  test('the gallery demo is read-only: it can be read but not written', async () => {
    const demoId = await templates.ensureDemo('booking')
    const demo = bookingData(await templates.readTables(demoId, 'booking'))
    expect(demo.readOnly).toBe(true)
    expect(demo.bookings.length).toBeGreaterThan(300)
    const ref = { id: demoId, owner_id: 'demo', read_only: true }
    expect((await read(ref)).bookings).toHaveLength(demo.bookings.length)
    const b = demo.bookings[0]
    for (const action of [
      { type: 'set-status', id: b.id, status: 'cancelled' },
      { type: 'book', id: randomUUID(), resourceId: b.resource_id, serviceId: b.service_id, customerId: b.customer_id, startsAt: at('10:00'), notes: '' },
      { type: 'close-day', weekday: 1 },
    ] satisfies BookingAction[]) {
      const error = await run(ref, action).catch((e: Error) => e)
      expect(errorKey((error as Error).message)).toBe('read_only')
    }
    expect(bookingData(await templates.readTables(demoId, 'booking')).opening_hours).toHaveLength(6)
  })
})
