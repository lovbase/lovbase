import { openStages, stageProbability, stages, type ActivityKind, type Stage } from '../../crm'
import type { ProjectDatabase } from '../database'
import type { TemplateHandler } from './index'
import { CREATED_AT, describeTables, insert } from './util'

// ── Sales Pipeline CRM ──
// SQL-backed: the app has no endpoint and writes one statement at a time through the SQL API, so
// the pipeline rules live in the database. An app the owner later rewrites and a query typed into
// the SQL console get the same bookkeeping: stage history, close dates and won/lost probabilities
// are never the client's job.
//
// SQLite cannot change NEW in a BEFORE trigger, so the rules that rewrite a deal run AFTER the
// write, as one corrective UPDATE of the same row (recursive triggers are off, so it does not
// re-enter itself). That is also why stage/probability/close-date consistency is not a table CHECK:
// `SET stage = 'won'` has to be allowed to land with the old probability before it is pinned.

/** A random v4 UUID, as the column default for rows the app inserts. */
const UUID = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`
const ID = `id TEXT PRIMARY KEY DEFAULT ${UUID}`
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',')
/** YYYY-MM-DD and a real calendar day (SQLite normalises 2026-02-30 to 2026-03-02). */
const day = (column: string) =>
  `CHECK(${column} IS NULL OR (${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(${column}) = ${column}))`
const named = (column: string, max: number) => `${column} TEXT NOT NULL CHECK(trim(${column}) <> '' AND length(${column}) <= ${max})`
const whole = (column: string, min: number, max: number) => `typeof(${column}) = 'integer' AND ${column} BETWEEN ${min} AND ${max}`
const today = `strftime('%Y-%m-%d', 'now')`
/** One `@`, something before it, a dot inside the domain, and no whitespace: the old `^[^\s@]+@[^\s@]+\.[^\s@]+$`. */
const email = `email = '' OR (
  instr(email, '@') > 1
  AND instr(substr(email, instr(email, '@') + 1), '@') = 0
  AND substr(email, instr(email, '@') + 1) GLOB '?*.?*'
  AND email NOT GLOB '*[' || char(32, 9, 10, 11, 12, 13) || ']*')`

/** Set only while a deals trigger writes history; nothing else may (`_lovbase_` is off limits to apps). */
const WRITER = '_lovbase_crm_history_writer'

const DDL = [
  `CREATE TABLE companies (
    ${ID}, ${CREATED_AT},
    ${named('name', 160)},
    industry TEXT NOT NULL DEFAULT '',
    website TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE contacts (
    ${ID}, ${CREATED_AT},
    company_id TEXT NOT NULL REFERENCES companies(id),
    ${named('name', 160)},
    title TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '' CHECK(${email}),
    phone TEXT NOT NULL DEFAULT '')`,
  // probability may be written as NULL ("the stage default"); the trigger fills it in.
  `CREATE TABLE deals (
    ${ID}, ${CREATED_AT},
    company_id TEXT NOT NULL REFERENCES companies(id),
    contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
    ${named('title', 200)},
    stage TEXT NOT NULL DEFAULT 'lead' CHECK(stage IN (${list(stages)})),
    amount_cents INTEGER NOT NULL DEFAULT 0 CHECK(${whole('amount_cents', 0, 1_000_000_000_000)}),
    probability INTEGER CHECK(probability IS NULL OR (${whole('probability', 0, 100)})),
    expected_close DATE ${day('expected_close')},
    owner TEXT NOT NULL DEFAULT '',
    closed_on DATE ${day('closed_on')},
    lost_reason TEXT)`,
  `CREATE TABLE activities (
    ${ID}, ${CREATED_AT},
    deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('call','email','meeting','note','task')),
    body TEXT NOT NULL DEFAULT '' CHECK(length(body) <= 4000),
    due_on DATE ${day('due_on')},
    done BOOLEAN NOT NULL DEFAULT 0 CHECK(done IN (0, 1)),
    CHECK(kind = 'task' OR due_on IS NULL))`,
  `CREATE TABLE deal_stage_history (
    ${ID}, ${CREATED_AT},
    deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    from_stage TEXT CHECK(from_stage IS NULL OR from_stage IN (${list(stages)})),
    to_stage TEXT NOT NULL CHECK(to_stage IN (${list(stages)})),
    changed_at DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`,
  `CREATE TABLE ${WRITER} (k INTEGER PRIMARY KEY CHECK(k = 1))`,
  `CREATE INDEX contacts_company ON contacts(company_id)`,
  `CREATE INDEX deals_company ON deals(company_id)`,
  `CREATE INDEX deals_contact ON deals(contact_id)`,
  `CREATE INDEX deals_stage ON deals(stage)`,
  `CREATE INDEX activities_deal ON activities(deal_id)`,
  `CREATE INDEX deal_stage_history_deal ON deal_stage_history(deal_id, changed_at)`,
]

const defaultProbability = `CASE NEW.stage ${openStages.map((s) => `WHEN '${s}' THEN ${stageProbability[s]}`).join(' ')} END`
const CLOSED = `NEW.stage IN ('won','lost')`
/** One history row for the deal, by the database alone. */
const history = (from: string, where: string) => `
    INSERT OR REPLACE INTO ${WRITER}(k) VALUES (1);
    INSERT INTO deal_stage_history(deal_id, from_stage, to_stage) SELECT NEW.id, ${from}, NEW.stage WHERE ${where};
    DELETE FROM ${WRITER};`
const contactCheck = `
    SELECT RAISE(ABORT, 'crm_contact_company')
      WHERE NEW.contact_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM contacts WHERE id = NEW.contact_id AND company_id = NEW.company_id);`

/** Installed after the seed, which writes five months of history with their real dates. */
const TRIGGERS = [
  // The contact has to work at the deal's company.
  `CREATE TRIGGER deals_contact_insert BEFORE INSERT ON deals BEGIN ${contactCheck} END`,
  `CREATE TRIGGER deals_contact_update BEFORE UPDATE ON deals BEGIN ${contactCheck} END`,
  // A new deal: won and lost pin the probability and stamp the close date (unless one was given),
  // a missing probability is the stage default, and the first history row is written.
  `CREATE TRIGGER deals_created AFTER INSERT ON deals BEGIN
    UPDATE deals SET
      probability = CASE WHEN NEW.stage = 'won' THEN 100 WHEN NEW.stage = 'lost' THEN 0
        ELSE coalesce(NEW.probability, ${defaultProbability}) END,
      closed_on = CASE WHEN ${CLOSED} THEN coalesce(NEW.closed_on, ${today}) END,
      lost_reason = CASE WHEN NEW.stage = 'lost' THEN NEW.lost_reason END
    WHERE id = NEW.id;
    ${history('NULL', '1')}
  END`,
  // A changed deal. Moving into an open stage resets the probability unless the same write set
  // one; moving into won/lost stamps today unless the same write set a date; a closed deal keeps
  // its close date; reopening clears it and the lost reason. A stage change adds a history row.
  `CREATE TRIGGER deals_changed AFTER UPDATE ON deals BEGIN
    SELECT RAISE(ABORT, 'crm_closed_on_required')
      WHERE ${CLOSED} AND NEW.closed_on IS NULL AND NOT (NEW.stage IS NOT OLD.stage AND OLD.closed_on IS NULL);
    UPDATE deals SET
      probability = CASE WHEN NEW.stage = 'won' THEN 100 WHEN NEW.stage = 'lost' THEN 0
        WHEN NEW.probability IS NULL OR (NEW.stage IS NOT OLD.stage AND NEW.probability IS OLD.probability) THEN ${defaultProbability}
        ELSE NEW.probability END,
      closed_on = CASE WHEN NOT ${CLOSED} THEN NULL
        WHEN NEW.stage IS NOT OLD.stage AND NEW.closed_on IS OLD.closed_on THEN ${today}
        ELSE NEW.closed_on END,
      lost_reason = CASE WHEN NEW.stage = 'lost' THEN NEW.lost_reason END
    WHERE id = NEW.id;
    ${history('OLD.stage', 'NEW.stage IS NOT OLD.stage')}
  END`,
  // History is append-only with a single author: rows come only from the triggers above and go
  // only with their deal (the cascade runs once the deal row is already gone).
  `CREATE TRIGGER deal_stage_history_insert BEFORE INSERT ON deal_stage_history BEGIN
    SELECT RAISE(ABORT, 'crm_history_is_automatic') WHERE NOT EXISTS (SELECT 1 FROM ${WRITER});
  END`,
  `CREATE TRIGGER deal_stage_history_update BEFORE UPDATE ON deal_stage_history BEGIN
    SELECT RAISE(ABORT, 'crm_history_is_automatic');
  END`,
  `CREATE TRIGGER deal_stage_history_delete BEFORE DELETE ON deal_stage_history BEGIN
    SELECT RAISE(ABORT, 'crm_history_is_automatic') WHERE EXISTS (SELECT 1 FROM deals WHERE id = OLD.deal_id);
  END`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['companies', '公司'],
  ['contacts', '联系人'],
  ['deals', '商机', { stage: stages }],
  ['activities', '跟进记录', { kind: ['call', 'email', 'meeting', 'note', 'task'] }],
  ['deal_stage_history', '阶段变更', { from_stage: stages, to_stage: stages }],
]

/** Deterministic, so every demo and every copy starts from the same believable five months. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

// [name, industry, city, domain]. Fictional throughout.
const companies: [string, string, string, string][] = [
  ['Greenfield Foods', 'food', 'Amsterdam', 'greenfield'],
  ['Northgate Freight', 'logistics', 'Hong Kong', 'northgate'],
  ['Starbridge Learning', 'education', 'Toronto', 'starbridge'],
  ['Harbourline Clinics', 'healthcare', 'Hong Kong', 'harbourline'],
  ['Farview Architects', 'design', 'Berlin', 'farview'],
  ['Bluefin Analytics', 'software', 'Singapore', 'bluefin'],
  ['Little Harvest Coffee', 'food', 'Melbourne', 'littleharvest'],
  ['Kestrel Robotics', 'manufacturing', 'Eindhoven', 'kestrel'],
  ['Coastline Travel', 'travel', 'Lisbon', 'coastline'],
  ['Maple & Finch Studio', 'design', 'London', 'maplefinch'],
  ['Cloudrest Software', 'software', 'Austin', 'cloudrest'],
  ['Tidewater Retail', 'retail', 'Sydney', 'tidewater'],
]
// [company, name, title, mailbox]
const contacts: [number, string, string, string][] = [
  [0, 'Lotte de Vries', 'Procurement Manager', 'lotte.devries'],
  [0, 'Bram Jansen', 'Head of IT', 'bram.jansen'],
  [1, 'Grace Leung', 'Head of Operations', 'grace.leung'],
  [1, 'Tom Whitaker', 'IT Director', 'tom.whitaker'],
  [1, 'Daniel Ho', 'Procurement Lead', 'daniel.ho'],
  [2, 'Rachel Kim', 'VP Academics', 'rachel.kim'],
  [2, 'Omar Haddad', 'Technical Lead', 'omar.haddad'],
  [3, 'Dr. Hannah Lau', 'Medical Director', 'hannah.lau'],
  [3, 'Marcus Chan', 'Practice Manager', 'marcus.chan'],
  [4, 'Katrin Vogel', 'Partner', 'katrin.vogel'],
  [4, 'Jonas Becker', 'Project Director', 'jonas.becker'],
  [5, 'Elena Petrova', 'VP Engineering', 'elena.petrova'],
  [5, 'Sam Okafor', 'Finance Manager', 'sam.okafor'],
  [6, 'Mia Thompson', 'Founder', 'mia.thompson'],
  [6, 'Liam Nguyen', 'Operations Manager', 'liam.nguyen'],
  [7, 'Ivy Zhang', 'Plant Manager', 'ivy.zhang'],
  [7, 'Ben Carter', 'CTO', 'ben.carter'],
  [8, 'Rui Almeida', 'General Manager', 'rui.almeida'],
  [8, 'Ines Costa', 'Head of Customer Service', 'ines.costa'],
  [9, 'Olivia Finch', 'Managing Director', 'olivia.finch'],
  [9, 'Noah Patel', 'Studio Manager', 'noah.patel'],
  [10, 'Derek Lane', 'Principal Architect', 'derek.lane'],
  [10, 'Maya Brooks', 'Procurement Specialist', 'maya.brooks'],
  [11, 'Chloe Martin', 'Head of Stores', 'chloe.martin'],
  [11, 'Jack Wilson', 'CIO', 'jack.wilson'],
]
const owners = ['Sofia Reyes', 'Alex Morgan', 'Jordan Lee', 'Priya Nair'] as const
/**
 * [company, title, amount in dollars, owner, final stage, created days ago, closed days ago,
 * furthest open stage reached (lost deals), lost reason]. Wins land in each of the last five
 * months, so the dashboard has a story to tell on any day the demo is opened.
 */
type SeedDeal = [number, string, number, number, Stage, number, number?, Stage?, string?]
const deals: SeedDeal[] = [
  [0, 'Store ordering system', 180_000, 0, 'won', 125, 84],
  [0, 'Cold-chain tracking pilot', 64_000, 2, 'proposal', 40],
  [1, 'Fleet telematics rollout', 420_000, 1, 'negotiation', 70],
  [1, 'Warehouse scanning add-on', 85_000, 1, 'won', 120, 62],
  [1, 'Customs paperwork automation', 150_000, 3, 'lost', 135, 88, 'proposal', 'competitor'],
  [2, 'Online course platform', 240_000, 2, 'won', 110, 40],
  [2, 'Teacher timetabling tool', 56_000, 2, 'qualified', 22],
  [3, 'Patient booking portal', 310_000, 3, 'proposal', 55],
  [3, 'Clinic analytics pilot', 48_000, 3, 'won', 80, 21],
  [4, 'Project collaboration workspace', 132_000, 0, 'negotiation', 60],
  [4, 'Drawing archive migration', 38_000, 0, 'lost', 100, 70, 'qualified', 'no_budget'],
  [5, 'Data platform licence', 560_000, 1, 'negotiation', 90],
  [5, 'Support plan renewal', 72_000, 1, 'won', 50, 12],
  [6, 'Loyalty app', 45_000, 2, 'won', 75, 33],
  [6, 'POS integration', 28_000, 2, 'lead', 6],
  [7, 'Assembly line dashboards', 260_000, 3, 'proposal', 35],
  [7, 'Spare parts portal', 90_000, 3, 'lost', 95, 45, 'negotiation', 'price'],
  [8, 'Itinerary management system', 175_000, 0, 'qualified', 28],
  [8, 'Peak-season support outsourcing', 60_000, 0, 'lost', 60, 18, 'lead', 'timing'],
  [9, 'Studio project tracker', 42_000, 1, 'won', 130, 100],
  [9, 'Client portal', 68_000, 1, 'lead', 9],
  [10, 'Self-hosted deployment', 380_000, 2, 'proposal', 48],
  [10, 'Security audit', 95_000, 0, 'won', 100, 55],
  [11, 'Inventory sync for 40 stores', 290_000, 3, 'qualified', 30],
  [11, 'Loyalty programme revamp', 150_000, 3, 'won', 170, 140],
  [0, 'Supplier reconciliation', 52_000, 0, 'lead', 3],
  [2, 'Parent messaging app', 88_000, 2, 'lost', 70, 30, 'proposal', 'no_decision'],
  [3, 'Telehealth integration', 205_000, 3, 'lead', 12],
  [5, 'Embedded BI module', 140_000, 1, 'qualified', 18],
  [7, 'Quality inspection pilot', 120_000, 1, 'won', 60, 6],
  [10, 'Data platform consulting', 160_000, 0, 'negotiation', 45],
  [11, 'Store staffing app', 76_000, 3, 'lead', 15],
  [1, 'Driver app localisation', 54_000, 1, 'qualified', 25],
  [4, 'Materials inventory', 66_000, 0, 'lost', 40, 8, 'negotiation', 'competitor'],
  [9, 'Brand asset library', 36_000, 1, 'won', 35, 2],
]
/** Days from today until an open deal is expected to close, by stage. One negotiation is overdue. */
const expectIn: Record<string, number[]> = {
  lead: [75, 62, 90, 58, 84],
  qualified: [48, 41, 55, 60, 37],
  proposal: [26, 33, 19, 38],
  negotiation: [9, -3, 14, 21],
}
const words = {
  created: ['Inbound from the website, early discovery.', 'Referral from an existing customer, intro call booked.', 'Met at the trade show; they have budget this year.'],
  call: ['Call on budget and rollout timing.', 'Walked their tech lead through the integration plan.'],
  meeting: ['On-site demo with their IT lead.', 'Solution review; pilot scope agreed.'],
  email: ['Sent the quote and implementation plan.', 'Followed up with the security and data-handling notes.'],
  won: 'Signed contract received; kickoff being scheduled.',
  lost: 'They are pausing for now; check back next quarter.',
  tasks: ['Send revised quote', 'Follow up on contract terms', 'Book pilot kickoff', 'Share a customer case study', 'Confirm the sign-off process'],
}

/**
 * Five months of pipeline, relative to `now`. Runs before the triggers exist, so the history keeps
 * its real dates; every row is what the triggers would have produced (the API tests check it).
 */
function seed(db: ProjectDatabase, now: Date) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  /** A moment `days` days ago at `hours` UTC (a European office morning), never later than now. */
  const at = (days: number, hours = 9) => new Date(Math.min(now.getTime() - 60_000, midnight - days * 86_400_000 + hours * 3_600_000))
  const dayOf = (days: number) => new Date(midnight - days * 86_400_000).toISOString().slice(0, 10)
  const rand = random(20261103)
  const pick = <T>(values: readonly T[]) => values[Math.floor(rand() * values.length)]

  const companyIds = companies.map(([name, industry, city, domain], index) =>
    insert(db, 'companies', { created_at: at(180, 1 + index * 0.1), name, industry, website: `https://${domain}.example`, city }),
  )
  const contactIds = new Map<number, string[]>()
  for (const [index, [company, name, title, mailbox]] of contacts.entries()) {
    // Hong Kong numbers, and otherwise the reserved fictional US range.
    const phone = companies[company][2] === 'Hong Kong' ? `+852 5550 ${String(1000 + index * 37).slice(-4)}` : `+1 202 555 01${String(100 + index).slice(-2)}`
    const id = insert(db, 'contacts', {
      created_at: at(178, 1 + index * 0.1), company_id: companyIds[company], name, title, email: `${mailbox}@${companies[company][3]}.example.invalid`, phone,
    })
    contactIds.set(company, [...(contactIds.get(company) ?? []), id])
  }

  const expectCursor: Record<string, number> = {}
  for (const [index, [company, title, dollars, owner, stage, created, closed, reached, lostReason]] of deals.entries()) {
    const people = contactIds.get(company) ?? []
    const open = closed === undefined
    // The stages walked through, oldest first: every open stage up to where it stands or stopped.
    const last = stage === 'won' ? 'negotiation' : stage === 'lost' ? reached! : stage
    const path: Stage[] = [...openStages.slice(0, openStages.indexOf(last) + 1), ...(open ? [] : [stage])]
    const end = open ? Math.max(1, Math.round(created * 0.3)) : closed
    const moments = path.map((_, i) => at(created - ((created - end) * i) / Math.max(1, path.length - 1), 1.5 + (index % 6) + ((index * 13) % 60) / 60))
    let expected: string
    if (open) {
      const offsets = expectIn[stage]
      const n = expectCursor[stage] ?? 0
      expectCursor[stage] = n + 1
      expected = dayOf(-offsets[n % offsets.length])
    } else expected = dayOf(closed + (index % 3) * 4 - 4)
    const id = insert(db, 'deals', {
      created_at: moments[0],
      company_id: companyIds[company],
      contact_id: people[index % people.length] ?? null,
      title,
      stage,
      amount_cents: dollars * 100,
      // A couple of reps override the stage default, the way real forecasts drift.
      probability: index === 2 ? 70 : index === 11 ? 60 : stageProbability[stage],
      expected_close: expected,
      owner: owners[owner],
      closed_on: open ? null : dayOf(closed),
      lost_reason: stage === 'lost' ? lostReason : null,
    })
    for (const [i, to] of path.entries())
      insert(db, 'deal_stage_history', { created_at: moments[i], deal_id: id, from_stage: i ? path[i - 1] : null, to_stage: to, changed_at: moments[i] })

    const activity = (when: Date, kind: ActivityKind, body: string, due: string | null = null, done = false) =>
      insert(db, 'activities', { created_at: when, deal_id: id, kind, body, due_on: due, done })
    const later = (moment: Date, hours: number) => new Date(Math.min(now.getTime() - 60_000, moment.getTime() + hours * 3_600_000))
    activity(later(moments[0], 0.5), 'note', pick(words.created))
    const kinds: ActivityKind[] = ['call', 'meeting', 'email']
    for (let i = 1; i < path.length; i++) {
      if (path[i] === 'won') activity(later(moments[i], 1), 'note', words.won)
      else if (path[i] === 'lost') activity(later(moments[i], 1), 'note', words.lost)
      else {
        const kind = kinds[(index + i) % kinds.length]
        activity(later(moments[i], -22), kind, pick(words[kind as 'call' | 'meeting' | 'email']))
      }
    }
    // Follow-ups: open deals mostly have one coming up (a few slipped past due); won deals show
    // the task that closed them out, done.
    if (open && index % 4 !== 3) {
      const due = index % 6 === 1 ? 2 : -((index % 9) + 1)
      activity(later(moments[moments.length - 1], 2), 'task', words.tasks[index % words.tasks.length], dayOf(due))
    } else if (stage === 'won')
      activity(later(moments[moments.length - 2], 3), 'task', words.tasks[(index + 2) % words.tasks.length], dayOf(closed! + 2), true)
  }
}

export const crm: TemplateHandler = {
  install(db, { now }) {
    for (const sql of DDL) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
    for (const sql of TRIGGERS) db.engine.exec(sql)
  },
}
