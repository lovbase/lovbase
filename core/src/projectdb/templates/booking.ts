import { DEMO_HISTORY_DAYS, MAX_BOOKING_HOURS, MAX_DURATION, MAX_PRICE_CENTS, MIN_DURATION } from '../../booking'
import type { ProjectDatabase } from '../database'
import type { TemplateHandler } from './index'
import { CREATED_AT, describeTables, insert } from './util'

// ── Bookings & Scheduling ──
// SQL-backed: the app writes through the SQL API, one statement at a time. The scheduling rules
// live here, in CHECK constraints and triggers, so the app, a rewritten copy and the SQL console
// all meet the same rules.

/** Ids for rows a statement inserts without one (opening hours), shaped like the app's UUIDs. */
const UUID_DEFAULT = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`
const ID = `id TEXT PRIMARY KEY DEFAULT ${UUID_DEFAULT}`

/**
 * Instants are stored as one text format, the one `Date.toISOString` writes:
 * 2026-11-02T02:00:00.000Z. In that format text order is time order, so the triggers compare
 * them as text. A write may use any form SQLite reads (an offset such as +08:00, no milliseconds);
 * the CHECKs normalise both sides before comparing and the triggers rewrite the row.
 */
const ISO = (x: string, modifier = '') => `strftime('%Y-%m-%dT%H:%M:%fZ', ${x}${modifier ? `, ${modifier}` : ''})`
const instant = (column: string) => `typeof(${column}) = 'text' AND ${ISO(column)} IS NOT NULL`
const whole = (column: string, min: number, max: number) =>
  `CHECK (typeof(${column}) = 'integer' AND ${column} BETWEEN ${min} AND ${max})`
const clock = (column: string) => `CHECK (${column} GLOB '[01][0-9]:[0-5][0-9]' OR ${column} GLOB '2[0-3]:[0-5][0-9]')`
const name = `name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120)`

const DDL = [
  `CREATE TABLE resources (
    ${ID}, ${CREATED_AT},
    ${name}, name_en TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('staff','room')),
    color TEXT NOT NULL DEFAULT '#3d8f86' CHECK (color GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
    active BOOLEAN NOT NULL DEFAULT 1 CHECK (active IN (0, 1)))`,
  `CREATE TABLE services (
    ${ID}, ${CREATED_AT},
    ${name}, name_en TEXT NOT NULL DEFAULT '',
    duration_min INTEGER NOT NULL ${whole('duration_min', MIN_DURATION, MAX_DURATION)} CHECK (duration_min % 5 = 0),
    price_cents INTEGER NOT NULL ${whole('price_cents', 0, MAX_PRICE_CENTS)},
    active BOOLEAN NOT NULL DEFAULT 1 CHECK (active IN (0, 1)))`,
  `CREATE TABLE customers (
    ${ID}, ${CREATED_AT},
    ${name},
    phone TEXT NOT NULL DEFAULT '' CHECK (length(phone) <= 40),
    email TEXT NOT NULL DEFAULT '' CHECK (length(email) <= 200),
    notes TEXT NOT NULL DEFAULT '')`,
  // ends_at and price_cents may arrive empty: the triggers fill them from the service straight
  // after the row lands and refuse the write if they are still empty then.
  `CREATE TABLE bookings (
    ${ID}, ${CREATED_AT},
    resource_id TEXT NOT NULL REFERENCES resources(id),
    service_id TEXT NOT NULL REFERENCES services(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),
    starts_at TIMESTAMP NOT NULL CHECK (${instant('starts_at')}),
    ends_at TIMESTAMP CHECK (ends_at IS NULL OR (${instant('ends_at')})),
    status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','completed','cancelled','no_show')),
    price_cents INTEGER CHECK (price_cents IS NULL OR (typeof(price_cents) = 'integer' AND price_cents BETWEEN 0 AND ${MAX_PRICE_CENTS})),
    notes TEXT NOT NULL DEFAULT '',
    CONSTRAINT bookings_positive_length CHECK (${ISO('ends_at')} > ${ISO('starts_at')}),
    CONSTRAINT bookings_max_length CHECK (${ISO('ends_at')} <= ${ISO('starts_at', `'+${MAX_BOOKING_HOURS} hours'`)}))`,
  `CREATE TABLE opening_hours (
    ${ID}, ${CREATED_AT},
    weekday INTEGER NOT NULL UNIQUE ${whole('weekday', 0, 6)},
    opens TEXT NOT NULL ${clock('opens')},
    closes TEXT NOT NULL ${clock('closes')},
    CHECK (closes > opens))`,
  `CREATE INDEX bookings_resource_starts ON bookings(resource_id, starts_at)`,
  `CREATE INDEX bookings_customer ON bookings(customer_id)`,
  `CREATE INDEX bookings_starts ON bookings(starts_at)`,
]

/**
 * The bookkeeping after any write to a booking, as trigger statements on the row `NEW.id`:
 * normalise the times, fill an empty end and price from the service, then refuse an overlap with
 * another non-cancelled booking for the same resource (half-open: 10–11 and 11–12 do not clash).
 * The fill only touches a row that needs it, so its own UPDATE trigger finds nothing left to do.
 * SQLite runs one writer at a time, so no other booking can land between the search and commit.
 */
const AFTER_WRITE = `
  UPDATE bookings SET
    starts_at = ${ISO('starts_at')},
    ends_at = ${ISO(`coalesce(ends_at, ${ISO('starts_at', `'+' || (SELECT s.duration_min FROM services s WHERE s.id = bookings.service_id) || ' minutes'`)})`)},
    price_cents = coalesce(price_cents, (SELECT s.price_cents FROM services s WHERE s.id = bookings.service_id))
  WHERE id = NEW.id AND (ends_at IS NULL OR price_cents IS NULL
    OR starts_at IS NOT ${ISO('starts_at')} OR ends_at IS NOT ${ISO('ends_at')});
  SELECT RAISE(ABORT, 'NOT NULL constraint failed: bookings.ends_at')
    FROM bookings WHERE id = NEW.id AND (ends_at IS NULL OR price_cents IS NULL);
  SELECT RAISE(ABORT, 'booking_overlap')
    FROM bookings n JOIN bookings b ON b.resource_id = n.resource_id AND b.id <> n.id
    WHERE n.id = NEW.id AND n.status <> 'cancelled' AND b.status <> 'cancelled'
      AND b.starts_at < n.ends_at AND b.ends_at > n.starts_at
      AND b.starts_at > ${ISO('n.starts_at', `'-${MAX_BOOKING_HOURS} hours'`)}
    LIMIT 1;`

const TRIGGERS = [
  // A paused person, room or service takes no new bookings; their history stays editable.
  `CREATE TRIGGER bookings_after_insert AFTER INSERT ON bookings BEGIN
    SELECT RAISE(ABORT, 'resource_inactive')
      WHERE NEW.status <> 'cancelled' AND EXISTS (SELECT 1 FROM resources WHERE id = NEW.resource_id AND NOT active);
    SELECT RAISE(ABORT, 'service_inactive')
      WHERE NEW.status <> 'cancelled' AND EXISTS (SELECT 1 FROM services WHERE id = NEW.service_id AND NOT active);
    ${AFTER_WRITE}
  END`,
  `CREATE TRIGGER bookings_after_update AFTER UPDATE ON bookings BEGIN
    ${AFTER_WRITE}
  END`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['resources', '资源', { kind: ['staff', 'room'] }],
  ['services', '服务项目'],
  ['customers', '客户'],
  ['bookings', '预约', { status: ['confirmed', 'completed', 'cancelled', 'no_show'] }],
  ['opening_hours', '营业时间'],
]

/** Deterministic, so every demo and every copy starts from the same believable six weeks. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

/** The demo studio is in Shanghai: UTC+8 all year round. */
const STUDIO_OFFSET_MS = 8 * 3_600_000

function seed(db: ProjectDatabase, today: Date) {
  let order = 0
  // Staggered by a millisecond so lists keep the order the rows are written in here.
  const stamp = () => new Date(today.getTime() - 60_000 + order++).toISOString()

  const hours: Record<number, [string, string]> = {
    1: ['09:00', '19:00'], 2: ['09:00', '19:00'], 3: ['09:00', '19:00'], 4: ['09:00', '19:00'],
    5: ['09:00', '19:00'], 6: ['10:00', '17:00'],
  }
  for (const [weekday, [opens, closes]] of Object.entries(hours))
    insert(db, 'opening_hours', { created_at: stamp(), weekday: Number(weekday), opens, closes })

  const resource = (name: string, name_en: string, kind: 'staff' | 'room', color: string) =>
    insert(db, 'resources', { created_at: stamp(), name, name_en, kind, color, active: true })
  const lin = resource('林医生', 'Dr. Lin', 'staff', '#3d8f86')
  const zhou = resource('周晓', 'Zoe Zhou', 'staff', '#d27f57')
  const chen = resource('马可', 'Marco Ruiz', 'staff', '#7682c6')
  const room = resource('理疗二室', 'Treatment room 2', 'room', '#b2973f')

  type Service = { id: string; duration_min: number }
  const service = (name: string, name_en: string, duration_min: number, price_cents: number, active = true): Service => ({
    id: insert(db, 'services', { created_at: stamp(), name, name_en, duration_min, price_cents, active }),
    duration_min,
  })
  const assessment = service('初诊评估', 'Initial assessment', 60, 18_000)
  const followUp = service('复诊理疗', 'Follow-up treatment', 45, 12_000)
  const rehab = service('运动康复训练', 'Sports rehab session', 60, 14_000)
  const massage = service('深层组织按摩', 'Deep tissue massage', 90, 16_000)
  const release = service('筋膜放松', 'Myofascial release', 30, 7_000)
  const shockwave = service('冲击波治疗', 'Shockwave therapy', 30, 11_000)
  service('体态筛查', 'Posture screening', 45, 9_500, false)

  const names = [
    'Ava Thompson', 'Lucas Moreau', 'Mia Okafor', 'Noah Fischer', 'Isabella Rossi', 'Ethan Brooks', 'Priya Patel', 'Mateo Garcia', 'Hannah Schmidt', 'Omar Haddad',
    'Emily Zhang', 'Kevin Wu', 'Sophie Chen', 'Daniel Li', 'Grace Huang', 'Ryan Xu', 'Olivia Sun', 'Jason Ma',
    'Sofia Almeida', 'James Walsh', 'Amara Nwosu', 'Felix Novak', 'Lena Berg', 'Diego Herrera', 'Yuki Tanaka', 'Aisha Rahman', 'Tom Becker', 'Nina Petrova',
    'Chloe Zhou', 'Leo Lin', 'Camila Santos', 'Oliver Hughes', 'Zara Khan', 'Elias Lindqvist', 'Maya Cohen', 'Arjun Mehta', 'Clara Dubois', 'Samuel Adeyemi', 'Ingrid Olsen', 'Rafael Costa',
  ]
  const customerNotes: Record<number, string> = {
    0: 'Six weeks after left knee surgery',
    3: 'Prefers afternoons',
    11: 'Training for a marathon',
    14: 'Prefers a female therapist',
    22: 'Allergic to massage oils',
  }
  const customers = names.map((name, i) =>
    insert(db, 'customers', {
      created_at: stamp(),
      name,
      // Fictional: 555-01xx is the range reserved for fiction, never assigned.
      phone: `+1 415 555 01${String(i).padStart(2, '0')}`,
      email: `${name.toLowerCase().replace(' ', '.')}@example.com`,
      notes: customerNotes[i] ?? '',
    }),
  )

  // What each resource tends to be booked for; repeats weight the draw.
  const mix = new Map<string, Service[]>([
    [lin, [assessment, assessment, followUp, followUp, rehab]],
    [zhou, [massage, release, followUp, massage, release]],
    [chen, [rehab, rehab, followUp, release, assessment]],
    [room, [shockwave, shockwave, release]],
  ])
  const bookingNotes = ['Limited right shoulder mobility', 'Runner’s knee', 'Lower back pain', 'Tennis elbow']
  const rand = random(20261103)
  const pick = <T,>(list: T[]) => list[Math.floor(rand() * list.length)]!
  const studioToday = new Date(today.getTime() + STUDIO_OFFSET_MS).toISOString().slice(0, 10)
  const at = (day: string, minutes: number) => new Date(Date.parse(day + 'T00:00:00Z') + minutes * 60_000 - STUDIO_OFFSET_MS)
  const clockMinutes = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3))
  const busy = new Map<string, [number, number][]>()

  for (let offset = -DEMO_HISTORY_DAYS; offset <= 14; offset++) {
    const day = new Date(Date.parse(studioToday + 'T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10)
    const open = hours[new Date(day + 'T00:00:00Z').getUTCDay()]
    if (!open) continue
    const [opens, closes] = open.map(clockMinutes) as [number, number]
    for (const r of [lin, zhou, chen, room]) {
      // Fuller in the past than further ahead, the way a diary fills up.
      const usual = r === room ? 2 + Math.floor(rand() * 2) : 4 + Math.floor(rand() * 3)
      const count = offset <= 0 ? usual : Math.max(1, Math.round(usual * Math.max(0.3, 1 - offset / 16)))
      let cursor = opens + pick([0, 0, 30, 60])
      for (let i = 0; i < count; i++) {
        const s = pick(mix.get(r)!)
        const start = cursor + (i === 0 ? 0 : pick([0, 0, 15, 15, 30, 45, 60, 90]))
        if (start + s.duration_min > closes) break
        cursor = start + s.duration_min
        const startsAt = at(day, start)
        const endsAt = at(day, cursor)
        // Regulars come back: the draw leans towards the front of the list. Nobody is in two
        // places at once.
        let customer = ''
        for (let tries = 0; tries < 6 && !customer; tries++) {
          const candidate = customers[Math.floor(rand() ** 1.7 * customers.length)]!
          const spans = busy.get(candidate) ?? []
          if (!spans.some(([a, b]) => a < endsAt.getTime() && startsAt.getTime() < b)) customer = candidate
        }
        if (!customer) continue
        busy.set(customer, [...(busy.get(customer) ?? []), [startsAt.getTime(), endsAt.getTime()]])
        const roll = rand()
        const status =
          endsAt <= today ? (roll < 0.07 ? 'no_show' : roll < 0.14 ? 'cancelled' : 'completed') : roll < 0.06 ? 'cancelled' : 'confirmed'
        const notes = s === assessment && rand() < 0.5 ? 'First visit' : rand() < 0.08 ? pick(bookingNotes) : ''
        const lead = (1 + Math.floor(rand() * 10)) * 86_400_000
        // ends_at and price_cents are left to the triggers, as the app leaves them.
        insert(db, 'bookings', {
          created_at: new Date(Math.min(startsAt.getTime() - lead, today.getTime() - 120_000)).toISOString(),
          resource_id: r,
          service_id: s.id,
          customer_id: customer,
          starts_at: startsAt.toISOString(),
          status,
          notes,
        })
      }
    }
  }
}

export const booking: TemplateHandler = {
  install(db, { now }) {
    for (const sql of [...DDL, ...TRIGGERS]) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
  },
}
