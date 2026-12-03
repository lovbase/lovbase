import {
  dayOf,
  employments,
  interviewKinds,
  jobStatuses,
  pipeline,
  recommendations,
  sources,
  stages,
  type Employment,
  type InterviewKind,
  type Recommendation,
  type Source,
  type Stage,
} from '../../recruiting'
import type { ProjectDatabase } from '../database'
import type { TemplateHandler } from './index'
import { all, CREATED_AT, describeTables, insert, uuid } from './util'

// ── Recruiting Pipeline ──
// SQL-backed: the app has no endpoint of its own and writes one statement at a time through the
// workspace SQL API. The hiring rules live in the database, so the app, an app the owner's agent
// rewrites and a statement typed into the SQL console all meet the same ones:
// - a candidate applies to a job once, and only while it is open;
// - every stage change is stamped and written to stage_events, which nothing else may write;
// - a hire fails if the job's seats are taken (SQLite runs one writer at a time, so two hires for
//   the last seat cannot both pass the count); the hire that fills the last seat closes the job;
//   a hire is final.
// Rejections are `RAISE(ABORT, '<code>')`: the message is the code, which `errorCode` in
// core/src/recruiting.ts and the app's labels know.

/** The stored timestamp format: the same as `created_at`, so text order is time order. */
const ts = (x: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${x})`
const NOW = ts(`'now'`)
const ID = `id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))`
const within = (column: string, values: readonly string[]) => `${column} IN (${values.map((v) => `'${v}'`).join(',')})`
const day = (column: string) =>
  `CHECK(${column} IS NULL OR (${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(${column}) IS ${column}))`
const whole = (column: string, low: number, high: number) =>
  `CHECK(${column} IS NULL OR (typeof(${column}) = 'integer' AND ${column} BETWEEN ${low} AND ${high}))`
/** The same shape as `isEmail`: one @, no whitespace, a dot with something either side in the domain. */
const email = `CHECK(instr(email, '@') > 1
    AND instr(substr(email, instr(email, '@') + 1), '@') = 0
    AND substr(email, instr(email, '@') + 1) GLOB '?*.?*'
    AND email NOT GLOB '*[ ' || char(9) || char(10) || char(13) || ']*')`
const raise = (code: string, when: string) => `SELECT RAISE(ABORT, '${code}') WHERE ${when};`
const hiredFor = (job: string, except?: string) =>
  `(SELECT count(*) FROM applications WHERE job_id = ${job} AND stage = 'hired'${except ? ` AND id <> ${except}` : ''})`
const latestEvent = (column: 'at' | 'to_stage', application: string) =>
  `(SELECT ${column} FROM stage_events WHERE application_id = ${application} ORDER BY rowid DESC LIMIT 1)`
/** When a stage change happened: now, unless the statement records a move that already happened. */
const changedAt = `CASE WHEN NEW.stage_changed_at IS NOT OLD.stage_changed_at THEN ${ts('NEW.stage_changed_at')} ELSE ${NOW} END`

const DDL = [
  `CREATE TABLE jobs (
    ${ID}, ${CREATED_AT},
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
    title_en TEXT NOT NULL DEFAULT '',
    department TEXT NOT NULL, location TEXT NOT NULL,
    employment TEXT NOT NULL DEFAULT 'full_time' CHECK(${within('employment', employments)}),
    status TEXT NOT NULL DEFAULT 'draft' CHECK(${within('status', jobStatuses)}),
    headcount INTEGER NOT NULL DEFAULT 1 CHECK(typeof(headcount) = 'integer' AND headcount BETWEEN 1 AND 500),
    opened_on TEXT ${day('opened_on')})`,
  `CREATE TABLE candidates (
    ${ID}, ${CREATED_AT},
    name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
    email TEXT NOT NULL ${email},
    phone TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'other' CHECK(${within('source', sources)}),
    current_title TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '')`,
  `CREATE UNIQUE INDEX candidates_email ON candidates(lower(email))`,
  // A person's applications, interviews and history leave with them when they ask to be removed.
  `CREATE TABLE applications (
    ${ID}, ${CREATED_AT},
    job_id TEXT NOT NULL REFERENCES jobs(id),
    candidate_id TEXT NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
    stage TEXT NOT NULL DEFAULT 'applied' CHECK(${within('stage', stages)}),
    rating INTEGER ${whole('rating', 1, 5)},
    rejected_reason TEXT,
    applied_on TEXT NOT NULL DEFAULT (date('now')) ${day('applied_on')},
    stage_changed_at TEXT NOT NULL DEFAULT (${NOW}),
    CHECK(stage <> 'rejected' OR coalesce(length(trim(rejected_reason)), 0) BETWEEN 1 AND 500),
    CONSTRAINT applications_once UNIQUE(job_id, candidate_id))`,
  `CREATE TABLE interviews (
    ${ID}, ${CREATED_AT},
    application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(${within('kind', interviewKinds)}),
    scheduled_at TEXT NOT NULL CHECK(${ts('scheduled_at')} IS NOT NULL),
    interviewer TEXT NOT NULL,
    score INTEGER ${whole('score', 1, 4)},
    recommendation TEXT CHECK(recommendation IS NULL OR ${within('recommendation', recommendations)}),
    feedback TEXT NOT NULL DEFAULT '',
    CHECK((score IS NULL) = (recommendation IS NULL)))`,
  `CREATE TABLE stage_events (
    ${ID}, ${CREATED_AT},
    application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    from_stage TEXT CHECK(from_stage IS NULL OR ${within('from_stage', stages)}),
    to_stage TEXT NOT NULL CHECK(${within('to_stage', stages)}),
    at TEXT NOT NULL DEFAULT (${NOW}))`,
  `CREATE INDEX applications_job_stage ON applications(job_id, stage)`,
  `CREATE INDEX applications_candidate ON applications(candidate_id)`,
  `CREATE INDEX interviews_application ON interviews(application_id)`,
  `CREATE INDEX stage_events_application_at ON stage_events(application_id, at)`,

  // Jobs: seats cannot drop below the people already hired; a job with applications cannot go back
  // to draft; a filled job reopens only with more seats.
  `CREATE TRIGGER jobs_guard BEFORE UPDATE OF headcount, status ON jobs BEGIN
    ${raise('headcount_below_hired', `NEW.headcount < ${hiredFor('NEW.id')}`)}
    ${raise('job_has_applications', `NEW.status = 'draft' AND EXISTS (SELECT 1 FROM applications WHERE job_id = NEW.id)`)}
    ${raise('headcount_filled', `OLD.status = 'closed' AND NEW.status <> 'closed' AND ${hiredFor('NEW.id')} >= NEW.headcount`)}
  END`,
  // A job gets its opening day when it first leaves draft (UTC calendar day).
  `CREATE TRIGGER jobs_opened_insert AFTER INSERT ON jobs WHEN NEW.status <> 'draft' AND NEW.opened_on IS NULL BEGIN
    UPDATE jobs SET opened_on = date('now') WHERE id = NEW.id;
  END`,
  `CREATE TRIGGER jobs_opened_update AFTER UPDATE OF status, opened_on ON jobs WHEN NEW.status <> 'draft' AND NEW.opened_on IS NULL BEGIN
    UPDATE jobs SET opened_on = date('now') WHERE id = NEW.id;
  END`,

  // Applications. A BEFORE trigger cannot change the row in SQLite, so the checks run before the
  // write and the stamping after it. The stage history is the source of truth for the clock:
  // `stage_changed_at` always equals the `at` of the application's latest stage event.
  `CREATE TRIGGER applications_insert_guard BEFORE INSERT ON applications BEGIN
    ${raise('invalid_stage_time', `NEW.stage_changed_at IS NOT NULL AND (${ts('NEW.stage_changed_at')} IS NULL OR ${ts('NEW.stage_changed_at')} > ${NOW})`)}
    ${raise('headcount_filled', `NEW.stage = 'hired' AND ${hiredFor('NEW.job_id')} >= (SELECT headcount FROM jobs WHERE id = NEW.job_id)`)}
    ${raise('job_closed', `NEW.stage = 'hired' AND (SELECT status FROM jobs WHERE id = NEW.job_id) IS NOT 'open'`)}
    ${raise('job_not_open', `NEW.stage <> 'hired' AND (SELECT status FROM jobs WHERE id = NEW.job_id) IS NOT 'open'`)}
  END`,
  `CREATE TRIGGER applications_inserted AFTER INSERT ON applications BEGIN
    INSERT INTO stage_events(application_id, from_stage, to_stage, at)
      VALUES (NEW.id, NULL, NEW.stage, coalesce(${ts('NEW.stage_changed_at')}, ${NOW}));
    UPDATE applications SET stage_changed_at = ${latestEvent('at', 'NEW.id')},
      rejected_reason = CASE WHEN NEW.stage = 'rejected' THEN NEW.rejected_reason END
      WHERE id = NEW.id;
    UPDATE jobs SET status = 'closed'
      WHERE NEW.stage = 'hired' AND id = NEW.job_id AND status <> 'closed' AND headcount <= ${hiredFor('NEW.job_id')};
  END`,
  // The pair and the day applied are fixed; a hire is final; a move recorded after the fact must
  // lie in the past and after the previous change, so the history always reads in order.
  `CREATE TRIGGER applications_update_guard BEFORE UPDATE ON applications BEGIN
    ${raise('application_locked', `NEW.job_id IS NOT OLD.job_id OR NEW.candidate_id IS NOT OLD.candidate_id OR NEW.applied_on IS NOT OLD.applied_on`)}
    ${raise('hired_is_final', `NEW.stage IS NOT OLD.stage AND OLD.stage = 'hired'`)}
    ${raise('invalid_stage_time', `NEW.stage IS NOT OLD.stage AND (${changedAt} IS NULL OR ${changedAt} > ${NOW} OR ${changedAt} < OLD.stage_changed_at)`)}
    ${raise('headcount_filled', `NEW.stage IS NOT OLD.stage AND NEW.stage = 'hired' AND ${hiredFor('NEW.job_id', 'NEW.id')} >= (SELECT headcount FROM jobs WHERE id = NEW.job_id)`)}
    ${raise('job_closed', `NEW.stage IS NOT OLD.stage AND NEW.stage = 'hired' AND (SELECT status FROM jobs WHERE id = NEW.job_id) = 'closed'`)}
  END`,
  // A stage change is logged and stamped, and the hire that takes the last seat closes the job.
  // Any other edit (a rating, a reason) leaves the clock where the last real change put it.
  `CREATE TRIGGER applications_updated AFTER UPDATE ON applications BEGIN
    INSERT INTO stage_events(application_id, from_stage, to_stage, at)
      SELECT NEW.id, OLD.stage, NEW.stage, ${changedAt} WHERE NEW.stage IS NOT OLD.stage;
    UPDATE applications SET stage_changed_at = ${latestEvent('at', 'NEW.id')},
      rejected_reason = CASE WHEN NEW.stage = 'rejected' THEN NEW.rejected_reason END
      WHERE id = NEW.id AND NEW.stage IS NOT OLD.stage;
    UPDATE applications SET stage_changed_at = ${latestEvent('at', 'NEW.id')}
      WHERE id = NEW.id AND NEW.stage IS OLD.stage AND NEW.stage_changed_at IS NOT ${latestEvent('at', 'NEW.id')};
    UPDATE jobs SET status = 'closed'
      WHERE NEW.stage IS NOT OLD.stage AND NEW.stage = 'hired' AND id = NEW.job_id AND status <> 'closed'
        AND headcount <= ${hiredFor('NEW.job_id')};
  END`,

  // Interview times are kept in the stored format, so they sort as text the way they sort in time.
  `CREATE TRIGGER interviews_time AFTER INSERT ON interviews WHEN NEW.scheduled_at IS NOT ${ts('NEW.scheduled_at')} BEGIN
    UPDATE interviews SET scheduled_at = ${ts('NEW.scheduled_at')} WHERE id = NEW.id;
  END`,
  `CREATE TRIGGER interviews_time_update AFTER UPDATE OF scheduled_at ON interviews WHEN NEW.scheduled_at IS NOT ${ts('NEW.scheduled_at')} BEGIN
    UPDATE interviews SET scheduled_at = ${ts('NEW.scheduled_at')} WHERE id = NEW.id;
  END`,

  // The history is the database's own. The only row that may be added is the next step of an
  // application's history as the application now stands, and the triggers above add exactly that
  // the moment the stage changes, so any other insert finds the step already logged. Rows are
  // never edited, and leave only with their application (the cascade when a candidate is removed).
  `CREATE TRIGGER stage_events_insert BEFORE INSERT ON stage_events
    WHEN NOT (
      NEW.to_stage IS (SELECT stage FROM applications WHERE id = NEW.application_id)
      AND NEW.from_stage IS ${latestEvent('to_stage', 'NEW.application_id')}
      AND NEW.from_stage IS NOT NEW.to_stage)
    BEGIN SELECT RAISE(ABORT, 'stage_events_managed'); END`,
  `CREATE TRIGGER stage_events_update BEFORE UPDATE ON stage_events
    BEGIN SELECT RAISE(ABORT, 'stage_events_managed'); END`,
  `CREATE TRIGGER stage_events_delete BEFORE DELETE ON stage_events
    WHEN EXISTS (SELECT 1 FROM applications WHERE id = OLD.application_id)
    BEGIN SELECT RAISE(ABORT, 'stage_events_managed'); END`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['jobs', '职位', { employment: employments, status: jobStatuses }],
  ['candidates', '候选人', { source: sources }],
  ['applications', '应聘', { stage: stages }],
  ['interviews', '面试', { kind: interviewKinds, recommendation: recommendations }],
  ['stage_events', '阶段记录', { from_stage: stages, to_stage: stages }],
]

/** Deterministic, so every demo and every copy starts from the same believable quarter. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

const HOUR = 3_600_000
const DAY = 24 * HOUR

type Final = Stage | `rejected@${'applied' | 'screening' | 'interview' | 'offer'}` | 'filled'
type JobPlan = {
  title: string
  title_en: string
  department: string
  location: string
  employment: Employment
  headcount: number
  openedDaysAgo: number | null
  status: 'draft' | 'open' | 'paused' | 'closed'
  team: string[]
  roles: string[]
  finals: Partial<Record<Final, number>>
}
// What each job's applications end up as. The filled job's hires close it through the trigger.
const jobPlans: JobPlan[] = [
  {
    title: '高级后端工程师', title_en: 'Senior Backend Engineer', department: 'Engineering', location: 'London',
    employment: 'full_time', headcount: 2, openedDaysAgo: 82, status: 'open',
    team: ['Daniel Ho', 'Jonas Weber', 'Priya Nair'], roles: ['Backend Engineer', 'Backend Developer', 'Software Engineer', 'Platform Engineer', 'Java Developer'],
    finals: { hired: 1, offer: 1, interview: 3, screening: 3, applied: 4, 'rejected@applied': 4, 'rejected@screening': 3, 'rejected@interview': 3, 'rejected@offer': 1 },
  },
  {
    title: '产品设计师', title_en: 'Product Designer', department: 'Design', location: 'Amsterdam',
    employment: 'full_time', headcount: 1, openedDaysAgo: 64, status: 'open',
    team: ['Maya Lin', 'Clara Fischer'], roles: ['UI/UX Designer', 'Interaction Designer', 'Visual Designer', 'Product Designer'],
    finals: { offer: 1, interview: 2, screening: 2, applied: 3, 'rejected@applied': 3, 'rejected@screening': 2, 'rejected@interview': 2 },
  },
  {
    title: '数据分析师', title_en: 'Data Analyst', department: 'Data', location: 'Remote',
    employment: 'full_time', headcount: 1, openedDaysAgo: 47, status: 'open',
    team: ['Priya Nair', 'Ivy Lam'], roles: ['Business Analyst', 'Data Analyst', 'BI Developer', 'Data Scientist'],
    finals: { interview: 3, screening: 2, applied: 3, 'rejected@applied': 2, 'rejected@screening': 2, 'rejected@interview': 1 },
  },
  {
    title: '客户成功经理', title_en: 'Customer Success Manager', department: 'Customer Success', location: 'Singapore',
    employment: 'full_time', headcount: 2, openedDaysAgo: 90, status: 'open',
    team: ['Ivy Lam', 'Maya Lin'], roles: ['Account Manager', 'Client Manager', 'Customer Success Lead', 'Key Account Manager'],
    finals: { hired: 2, filled: 3, 'rejected@applied': 3, 'rejected@screening': 3, 'rejected@interview': 2, 'rejected@offer': 1 },
  },
  {
    title: '前端开发实习生', title_en: 'Frontend Engineering Intern', department: 'Engineering', location: 'Berlin',
    employment: 'intern', headcount: 3, openedDaysAgo: 36, status: 'open',
    team: ['Jonas Weber', 'Daniel Ho'], roles: ['Computer Science student', 'Computer Science undergraduate', 'Frontend intern', 'Software Engineering student'],
    finals: { hired: 1, offer: 1, interview: 2, screening: 3, applied: 3, 'rejected@applied': 2, 'rejected@screening': 2, 'rejected@interview': 1 },
  },
  {
    title: '内容营销（合同）', title_en: 'Content Marketer (Contract)', department: 'Marketing', location: 'Remote',
    employment: 'contract', headcount: 1, openedDaysAgo: 55, status: 'paused',
    team: ['Clara Fischer', 'Maya Lin'], roles: ['Content Writer', 'Social Media Manager', 'Copywriter', 'Marketing Specialist'],
    finals: { interview: 1, screening: 2, applied: 2, 'rejected@applied': 2, 'rejected@screening': 1 },
  },
  {
    title: '财务运营负责人', title_en: 'Finance Operations Lead', department: 'Finance', location: 'London',
    employment: 'full_time', headcount: 1, openedDaysAgo: null, status: 'draft',
    team: [], roles: [], finals: {},
  },
]

// Fictional people. Emails use the reserved .invalid domain; phones the reserved 555-01xx range.
const people: [string, string][] = [
  ['Wei Zhang', 'wei.zhang'], ['Emily Carter', 'emily.carter'], ['Mei Lin', 'mei.lin'], ['Marcus Bell', 'marcus.bell'],
  ['Mateo Alvarez', 'mateo.alvarez'], ['Sofia Ramos', 'sofia.ramos'], ['Anya Volkov', 'anya.volkov'], ['Arjun Mehta', 'arjun.mehta'],
  ['Kwame Mensah', 'kwame.mensah'], ['Hannah Weber', 'hannah.weber'], ['Sienna Walsh', 'sienna.walsh'], ['Leo Tanaka', 'leo.tanaka'],
  ['Rafael Duarte', 'rafael.duarte'], ['Chloe Martin', 'chloe.martin'], ['Jun Park', 'jun.park'], ['Noah Kim', 'noah.kim'],
  ['Ingrid Berg', 'ingrid.berg'], ['Grace Okafor', 'grace.okafor'], ['Omar Farouk', 'omar.farouk'], ['Lucas Silva', 'lucas.silva'],
  ['Camille Dubois', 'camille.dubois'], ['Isabel Moreau', 'isabel.moreau'], ['Liam Doyle', 'liam.doyle'], ['Ethan Wright', 'ethan.wright'],
  ['Hana Sato', 'hana.sato'], ['Aisha Rahman', 'aisha.rahman'], ['Diego Herrera', 'diego.herrera'], ['Oliver Grant', 'oliver.grant'],
  ['Nora Lindgren', 'nora.lindgren'], ['Mei Tan', 'mei.tan'], ['Kai Nakamura', 'kai.nakamura'], ['Daniel Novak', 'daniel.novak'],
  ['Amara Diallo', 'amara.diallo'], ['Ryan Chua', 'ryan.chua'], ['Theo Jansen', 'theo.jansen'], ['Amelia Hughes', 'amelia.hughes'],
  ['Leila Karimi', 'leila.karimi'], ['Kenji Mori', 'kenji.mori'], ['Andre Santos', 'andre.santos'], ['Zoe Fischer', 'zoe.fischer'],
  ['Mia Kowalski', 'mia.kowalski'], ['Victor Lindqvist', 'victor.lindqvist'], ['Ravi Shah', 'ravi.shah'], ['Nadia Petrova', 'nadia.petrova'],
  ['Sara Eriksson', 'sara.eriksson'], ['Samuel Osei', 'samuel.osei'], ['Jin Lee', 'jin.lee'], ['Julia Costa', 'julia.costa'],
  ['Alice Nguyen', 'alice.nguyen'], ['Ben Archer', 'ben.archer'], ['Pablo Fernandez', 'pablo.fernandez'], ['Lina Haddad', 'lina.haddad'],
  ['Fatima Zahra', 'fatima.zahra'], ['Tomás Ruiz', 'tomas.ruiz'], ['Sebastian Koch', 'sebastian.koch'], ['Freya Olsen', 'freya.olsen'],
  ['Ana Pereira', 'ana.pereira'], ['Hugo Laurent', 'hugo.laurent'], ['Dev Patel', 'dev.patel'], ['Priya Iyer', 'priya.iyer'],
  ['Lily Huang', 'lily.huang'], ['Jack Turner', 'jack.turner'], ['Eva Novotna', 'eva.novotna'], ['Yara Nasser', 'yara.nasser'],
  ['Tariq Hassan', 'tariq.hassan'], ['Elena Rossi', 'elena.rossi'], ['Niko Virtanen', 'niko.virtanen'], ['Felix Braun', 'felix.braun'],
  ['Chiara Bianchi', 'chiara.bianchi'], ['Ivy Chen', 'ivy.chen'],
]

// Typical days in each stage before the next step, as [shortest, longest].
const stint: Record<'applied' | 'screening' | 'interview' | 'offer', [number, number]> = {
  applied: [1, 5],
  screening: [3, 9],
  interview: [6, 15],
  offer: [2, 7],
}
const reasonsAt: Record<string, string[]> = {
  applied: ['experience', 'location', 'skills', 'experience'],
  screening: ['skills', 'compensation', 'withdrew', 'experience'],
  interview: ['skills', 'experience', 'withdrew', 'Accepted a counter-offer from current employer'],
  offer: ['compensation', 'Asked for more than the approved band'],
}
const praise = ['Clear thinker, explained trade-offs well.', 'Strong fundamentals; would raise the bar on the team.', 'Great ownership stories, very collaborative.', 'Solid. Communicates crisply under pressure.']
const doubts = ['Struggled with the system design prompt.', 'Experience is thinner than the CV suggests.', 'Good energy, but gaps in the core skills.', 'Unclear motivation for the role.']

type Op = { at: number; run: () => unknown }

function seed(db: ProjectDatabase, today: Date) {
  const rand = random(20261104)
  const between = (low: number, high: number) => low + rand() * (high - low)
  const pick = <T>(values: readonly T[]) => values[Math.floor(rand() * values.length)]
  const now = today.getTime()
  // Nothing is seeded later than two hours ago: the stage trigger refuses moves in the future.
  const latest = now - 2 * HOUR
  // Office hours in UTC+8, where this fictional company sits.
  const officeHours = (t: number, hour = 2 + Math.floor(rand() * 7)) => {
    const d = new Date(t)
    d.setUTCHours(hour, pick([0, 15, 30, 45]), 0, 0)
    return d.getTime()
  }

  const jobs = jobPlans.map((plan, index) => ({
    ...plan,
    id: uuid(),
    opened: plan.openedDaysAgo === null ? null : officeHours(now - plan.openedDaysAgo * DAY, 1),
    index,
  }))
  for (const job of jobs)
    insert(db, 'jobs', {
      id: job.id,
      // Staggered by a millisecond so they list in the order written here.
      created_at: new Date(now + job.index).toISOString(),
      title: job.title,
      title_en: job.title_en,
      department: job.department,
      location: job.location,
      employment: job.employment,
      headcount: job.headcount,
      status: job.status === 'draft' ? 'draft' : 'open',
      opened_on: job.opened === null ? null : dayOf(new Date(job.opened)),
    })

  type Plan = { job: (typeof jobs)[number]; final: Final; person: number; id: string; path: { stage: Stage; at: number; reason?: string }[] }
  const plans: Plan[] = []
  for (const job of jobs)
    for (const [final, count] of Object.entries(job.finals) as [Final, number][])
      for (let i = 0; i < count; i++) plans.push({ job, final, person: -1, id: uuid(), path: [] })
  // Shuffle, then hand out people: everyone applies once, a few apply to a second job.
  for (let i = plans.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[plans[i], plans[j]] = [plans[j], plans[i]]
  }
  plans.forEach((plan, i) => {
    if (i < people.length) plan.person = i
    else {
      let person = Math.floor(rand() * people.length)
      while (plans.some((p) => p.person === person && p.job === plan.job)) person = (person + 1) % people.length
      plan.person = person
    }
  })

  // Lay each application's path out in time, keeping it inside its job's window and the past.
  const filledAt = new Map<string, number>()
  for (const plan of plans) {
    const [kind, at] = plan.final.split('@') as [string, string | undefined]
    const end: Stage =
      kind === 'filled' ? pick(['screening', 'interview'] as const) : kind === 'rejected' ? (at as Stage) : (kind as Stage)
    const steps = pipeline.slice(0, pipeline.indexOf(end as (typeof pipeline)[number]) + 1) as Stage[]
    const terminal = kind === 'rejected' || kind === 'hired'
    const spans = steps.slice(0, -1).map((s) => between(...stint[s as keyof typeof stint]) * DAY)
    // Terminal paths also spend the last stage before the decision; open ones are still in it.
    const tail = kind === 'rejected' ? between(...stint[end as keyof typeof stint]) * DAY : 0
    const waiting = terminal || kind === 'filled' ? 0 : between(0.4, 1.4) * between(...stint[end as keyof typeof stint]) * DAY
    let total = spans.reduce((a, b) => a + b, 0) + tail
    const opened = plan.job.opened! + 0.3 * DAY
    // The job that fills takes its applications in the first month, and both hires land after
    // that: the trigger closes it on the second hire and turns away anyone applying later.
    const fills = !!plan.job.finals.filled
    const cutoff = fills ? opened + 30 * DAY : latest
    let start =
      fills && kind === 'hired'
        ? Math.min(latest - total, Math.max(opened, cutoff + between(1, 8) * DAY - total))
        : terminal || kind === 'filled'
          ? between(opened, Math.max(opened, Math.min(cutoff, latest - total)))
          : latest - waiting - total
    if (start < opened) {
      const room = Math.max(DAY, latest - waiting - opened)
      const scale = Math.min(1, room / Math.max(total, 1))
      spans.forEach((_, i) => (spans[i] *= scale))
      total *= scale
      start = opened
    }
    let t = officeHours(start)
    plan.path.push({ stage: 'applied', at: t })
    steps.slice(1).forEach((stage, i) => {
      t = Math.min(latest, t + spans[i])
      plan.path.push({ stage, at: t })
    })
    if (kind === 'rejected') plan.path.push({ stage: 'rejected', at: Math.min(latest, t + tail), reason: pick(reasonsAt[end]) })
    if (kind === 'hired') filledAt.set(plan.job.id, Math.max(filledAt.get(plan.job.id) ?? 0, t))
  }
  // The recruiter tells the people still in process once the last seat is taken.
  for (const plan of plans)
    if (plan.final === 'filled') {
      const closed = filledAt.get(plan.job.id)!
      const last = plan.path[plan.path.length - 1].at
      plan.path.push({ stage: 'rejected', at: Math.min(latest, Math.max(closed, last) + between(1, 3) * DAY), reason: 'filled' })
    }

  // Candidates, sourced in a way that makes the channels differ believably.
  const best = new Map<number, Plan>()
  for (const plan of plans) if (!best.has(plan.person)) best.set(plan.person, plan)
  const sourceFor = (final: Final): Source => {
    const weights: Record<Source, number> =
      final === 'hired' || final === 'offer'
        ? { referral: 45, linkedin: 25, agency: 20, website: 10, other: 0 }
        : final === 'rejected@applied'
          ? { referral: 3, linkedin: 32, agency: 5, website: 45, other: 15 }
          : { referral: 15, linkedin: 35, agency: 12, website: 28, other: 10 }
    let roll = rand() * 100
    for (const source of sources) if ((roll -= weights[source]) < 0) return source
    return 'linkedin'
  }
  const candidateIds: string[] = []
  const notes = ['Referred by Daniel Ho.', 'Available from next month.', 'Open to relocating.', 'Three-month notice period.', 'Prefers hybrid work.']
  for (const [index, [name, handle]] of people.entries()) {
    const plan = best.get(index)!
    const id = uuid()
    candidateIds.push(id)
    const firstAt = Math.min(...plans.filter((p) => p.person === index).map((p) => p.path[0].at))
    insert(db, 'candidates', {
      id,
      created_at: new Date(firstAt - HOUR).toISOString(),
      name,
      email: `${handle}@example.invalid`,
      phone: index % 4 === 3 ? '' : `+1 202 555 01${String(index).padStart(2, '0')}`,
      source: sourceFor(plan.final),
      current_title: pick(plan.job.roles),
      notes: index % 9 === 4 ? pick(notes) : '',
    })
  }

  // Replay every stage change in time order through the real triggers: they write the history,
  // enforce the seats and close the filled job, exactly as they will for the person using it.
  const ops: Op[] = []
  for (const plan of plans) {
    const [first, ...rest] = plan.path
    const furthestIndex = plan.path.filter((p) => p.stage !== 'rejected').length - 1
    const rating = furthestIndex >= 1 ? Math.min(5, Math.max(1, Math.round(between(1.6, 3.2) + furthestIndex * 0.45))) : null
    ops.push({
      at: first.at,
      run: () =>
        insert(db, 'applications', {
          id: plan.id,
          created_at: new Date(first.at).toISOString(),
          job_id: plan.job.id,
          candidate_id: candidateIds[plan.person],
          stage: 'applied',
          applied_on: dayOf(new Date(first.at)),
          stage_changed_at: new Date(first.at).toISOString(),
          rating,
        }),
    })
    for (const step of rest)
      ops.push({
        at: step.at,
        run: () =>
          all(db, `UPDATE applications SET stage = ?, rejected_reason = ?, stage_changed_at = ? WHERE id = ?`, [
            step.stage,
            step.reason ?? null,
            new Date(step.at).toISOString(),
            plan.id,
          ]),
      })
  }
  ops.sort((a, b) => a.at - b.at)
  for (const op of ops) op.run()
  for (const job of jobs)
    if (job.status === 'paused') all(db, `UPDATE jobs SET status = 'paused' WHERE id = ?`, [job.id])

  // Interviews: a phone screen during screening, then a loop during the interview stage. Past
  // ones carry scorecards that lean the way the application went; a few still await feedback,
  // and the people interviewing now have their next round on the calendar.
  let awaiting = 0
  for (const plan of plans) {
    const team = plan.job.team
    const outcome = plan.path[plan.path.length - 1].stage
    const reachedOffer = plan.path.some((p) => p.stage === 'offer')
    const positive = outcome === 'hired' || reachedOffer || (outcome !== 'rejected' && rand() < 0.6)
    const book = (kind: InterviewKind, when: number, from: number, until?: number) => {
      // Office hours can shift a time by most of a day; keep it inside the stage it belongs to.
      const at = until === undefined ? Math.max(from + HOUR, when) : Math.min(until - HOUR, Math.max(from + HOUR, when))
      const interviewer = pick(team)
      const leaving = outcome === 'rejected'
      let scored = at < latest
      // A handful of recent rounds for people still in process are waiting on the interviewer.
      if (scored && !leaving && outcome !== 'hired' && at > now - 5 * DAY && awaiting < 4) {
        scored = false
        awaiting++
      }
      const good = positive || (!leaving && rand() < 0.5)
      const score = good ? pick([3, 3, 4]) : pick([1, 2, 2])
      const recommendation: Recommendation = good ? (score === 4 ? 'strong_yes' : 'yes') : score === 1 ? 'strong_no' : 'no'
      insert(db, 'interviews', {
        created_at: new Date(Math.min(latest, from)).toISOString(),
        application_id: plan.id,
        kind,
        scheduled_at: new Date(at).toISOString(),
        interviewer,
        ...(scored ? { score, recommendation, feedback: pick(good ? praise : doubts) } : {}),
      })
    }
    const entered = (stage: Stage) => plan.path.find((p) => p.stage === stage)?.at
    const left = (stage: Stage) => {
      const i = plan.path.findIndex((p) => p.stage === stage)
      return i >= 0 ? plan.path[i + 1]?.at : undefined
    }
    const screening = entered('screening')
    if (screening && rand() < 0.6) {
      const until = left('screening')
      book('phone', officeHours(screening + ((until ?? now + 3 * DAY) - screening) * between(0.2, 0.6)), screening, until)
    }
    const interview = entered('interview')
    if (interview) {
      const until = left('interview')
      const rounds: InterviewKind[] = plan.job.employment === 'intern' ? ['technical'] : ['technical', 'onsite', 'culture']
      const finishing = until !== undefined
      const count = finishing ? (outcome === 'rejected' ? 1 + Math.floor(rand() * 2) : rounds.length) : 1 + Math.floor(rand() * 2)
      for (let i = 0; i < Math.min(count, rounds.length); i++) {
        const window = (until ?? latest) - interview
        let at = officeHours(interview + window * ((i + 0.5) / Math.max(count, 1)))
        // The last round of someone still interviewing is coming up in the next week or so.
        if (!finishing && i === count - 1 && i > 0) at = officeHours(now + between(1, 9) * DAY)
        if (!finishing && count === 1 && rand() < 0.5) at = officeHours(now + between(1, 9) * DAY)
        book(rounds[i], at, interview, until)
      }
    }
  }
}

export const recruiting: TemplateHandler = {
  install(db, { now }) {
    for (const sql of DDL) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
  },
}
