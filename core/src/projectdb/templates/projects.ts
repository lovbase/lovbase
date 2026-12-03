import { POSITION_STEP, priorities, statuses, type Priority, type Status } from '../../projects'
import type { ProjectDatabase } from '../database'
import type { TemplateHandler } from './index'
import { CREATED_AT, describeTables, insert, uuid } from './util'

// ── Project Board ──
// SQL-backed: the app writes one statement per action through the workspace SQL API, and the
// triggers below do the bookkeeping, so a write from the app, the SQL console or an app the owner
// later rewrites gets the same task numbers, completion times and history.

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`
/** A random v4 UUID, so the app can insert rows without choosing an id. */
const UUID = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' ||
  substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`
const ID = `id TEXT NOT NULL PRIMARY KEY DEFAULT ${UUID}, ${CREATED_AT}`
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',')
const hexColor = (column: string) => `${column} GLOB '#${'[0-9a-fA-F]'.repeat(6)}'`
const trimmed = (column: string, max: number) => `length(trim(${column})) BETWEEN 1 AND ${max}`
/** Internal, so the app scope cannot name it: only the task triggers open it to write history. */
const GATE = '_lovbase_task_history_gate'

const TABLES = [
  `CREATE TABLE members (${ID},
    name TEXT NOT NULL CHECK (${trimmed('name', 80)}),
    role TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#71717a' CHECK (${hexColor('color')}))`,
  `CREATE TABLE projects (${ID},
    name TEXT NOT NULL CHECK (${trimmed('name', 80)}),
    key TEXT NOT NULL UNIQUE CHECK (length(key) BETWEEN 2 AND 6 AND key GLOB '[A-Z]*' AND NOT key GLOB '*[^A-Z0-9]*'),
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#5e5ce6' CHECK (${hexColor('color')}),
    archived BOOLEAN NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)))`,
  // number and position are filled in by the insert trigger, so they cannot be NOT NULL here;
  // the triggers keep them set from the end of the inserting statement on.
  `CREATE TABLE tasks (${ID},
    project_id TEXT NOT NULL REFERENCES projects(id),
    number INTEGER CHECK (number > 0),
    title TEXT NOT NULL CHECK (${trimmed('title', 200)}),
    description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN (${list(statuses)})),
    priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN (${list(priorities)})),
    assignee_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    points INTEGER CHECK (points IS NULL OR points IN (0,1,2,3,5,8,13)),
    due_on TEXT CHECK (due_on IS NULL OR (due_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(due_on) = due_on)),
    position REAL,
    completed_at DATETIME,
    UNIQUE (project_id, number))`,
  // A task takes its comments and history with it; a departed member leaves them unattributed.
  `CREATE TABLE comments (${ID},
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    author_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    body TEXT NOT NULL CHECK (${trimmed('body', 4000)}))`,
  `CREATE TABLE task_events (${ID},
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('created','status','assignee')),
    from_value TEXT,
    to_value TEXT,
    at DATETIME NOT NULL DEFAULT (${NOW}))`,
  `CREATE INDEX tasks_column ON tasks(project_id, status, position)`,
  `CREATE INDEX tasks_assignee ON tasks(assignee_id)`,
  `CREATE INDEX comments_task ON comments(task_id)`,
  `CREATE INDEX task_events_task ON task_events(task_id, at)`,
  `CREATE TABLE ${GATE} (open INTEGER PRIMARY KEY)`,
]

/** What completed_at must be after an update: stamped on entering done, kept in it, cleared out of it. */
const COMPLETED = `CASE WHEN NEW.status <> 'done' THEN NULL WHEN OLD.status <> 'done' THEN ${NOW}
  ELSE coalesce(OLD.completed_at, NEW.completed_at) END`

/**
 * Created after the seed, which writes history that already happened. SQLite runs one writer at a
 * time, so max + 1 inside the inserting statement cannot hand two tasks the same number.
 */
const TRIGGERS = [
  // Before an insert: no new work in an archived project; the number is the database's to give.
  `CREATE TRIGGER task_before_insert BEFORE INSERT ON tasks BEGIN
    SELECT RAISE(ABORT, 'project_archived') FROM projects WHERE id = NEW.project_id AND archived;
    SELECT RAISE(ABORT, 'task_identity_locked') WHERE NEW.number IS NOT NULL;
  END`,
  // After an insert: number it within its project, place it at the bottom of its column unless
  // the writer chose a position, stamp completion, and record the creation.
  `CREATE TRIGGER task_after_insert AFTER INSERT ON tasks BEGIN
    UPDATE tasks SET
      number = (SELECT coalesce(max(t.number), 0) + 1 FROM tasks t WHERE t.project_id = NEW.project_id AND t.id <> NEW.id),
      position = coalesce(NEW.position, (SELECT coalesce(max(t.position), 0) + ${POSITION_STEP} FROM tasks t
        WHERE t.project_id = NEW.project_id AND t.status = NEW.status AND t.id <> NEW.id)),
      completed_at = CASE WHEN NEW.status = 'done' THEN ${NOW} END
    WHERE id = NEW.id;
    INSERT INTO ${GATE}(open) VALUES (1);
    INSERT INTO task_events(task_id, kind, to_value) VALUES (NEW.id, 'created', NEW.status);
    DELETE FROM ${GATE};
  END`,
  // Identity is fixed once numbered (the insert trigger is the only writer that finds it unset).
  `CREATE TRIGGER task_identity BEFORE UPDATE OF number, project_id ON tasks
    WHEN NEW.project_id IS NOT OLD.project_id OR (OLD.number IS NOT NULL AND NEW.number IS NOT OLD.number) BEGIN
    SELECT RAISE(ABORT, 'task_identity_locked');
  END`,
  `CREATE TRIGGER task_position BEFORE UPDATE OF position ON tasks WHEN NEW.position IS NULL BEGIN
    SELECT RAISE(ABORT, 'invalid_position');
  END`,
  // completed_at follows the status, whatever the statement wrote into it.
  `CREATE TRIGGER task_completion AFTER UPDATE OF status, completed_at ON tasks
    WHEN OLD.number IS NOT NULL AND NEW.completed_at IS NOT (${COMPLETED}) BEGIN
    UPDATE tasks SET completed_at = ${COMPLETED} WHERE id = NEW.id;
  END`,
  // The history the activity feed and cycle-time report read. Status before assignee, as before.
  `CREATE TRIGGER task_history AFTER UPDATE OF status, assignee_id ON tasks
    WHEN NEW.status IS NOT OLD.status OR NEW.assignee_id IS NOT OLD.assignee_id BEGIN
    INSERT INTO ${GATE}(open) VALUES (1);
    INSERT INTO task_events(task_id, kind, from_value, to_value)
      SELECT NEW.id, 'status', OLD.status, NEW.status WHERE NEW.status IS NOT OLD.status;
    INSERT INTO task_events(task_id, kind, from_value, to_value)
      SELECT NEW.id, 'assignee', OLD.assignee_id, NEW.assignee_id WHERE NEW.assignee_id IS NOT OLD.assignee_id;
    DELETE FROM ${GATE};
  END`,
  // History is append-only: only the task triggers write it, nothing edits it, and it leaves
  // only along with its task.
  `CREATE TRIGGER history_insert BEFORE INSERT ON task_events WHEN NOT EXISTS (SELECT 1 FROM ${GATE}) BEGIN
    SELECT RAISE(ABORT, 'history_append_only');
  END`,
  `CREATE TRIGGER history_update BEFORE UPDATE ON task_events BEGIN
    SELECT RAISE(ABORT, 'history_append_only');
  END`,
  `CREATE TRIGGER history_delete BEFORE DELETE ON task_events WHEN EXISTS (SELECT 1 FROM tasks t WHERE t.id = OLD.task_id) BEGIN
    SELECT RAISE(ABORT, 'history_append_only');
  END`,
]

const LABELS: [string, string, Record<string, string[]>?][] = [
  ['members', '成员'],
  ['projects', '项目'],
  ['tasks', '任务', { status: statuses, priority: ['low', 'medium', 'high', 'urgent'] }],
  ['comments', '评论'],
  ['task_events', '任务动态', { kind: ['created', 'status', 'assignee'] }],
]

const iso = (ms: number) => new Date(ms).toISOString()

/** Deterministic, so every demo and every copy starts from the same believable eight weeks. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

type Plan = [project: 'WEB' | 'MOB' | 'API', title: string, status: Status, priority: Priority, assignee: number | null, points: number | null]
// Done tasks are listed oldest completion first; open ones in no particular order.
const plans: Plan[] = [
  ['WEB', 'Audit current marketing site for broken links', 'done', 'medium', 4, 2],
  ['API', 'Draft v1 resource naming guidelines', 'done', 'high', 2, 3],
  ['MOB', 'Set up crash reporting in the beta build', 'done', 'high', 3, 2],
  ['WEB', 'Define type scale and spacing tokens', 'done', 'high', 1, 3],
  ['API', 'Rate limiter middleware with per-key buckets', 'done', 'urgent', 2, 5],
  ['MOB', 'Migrate navigation to stack + tab layout', 'done', 'medium', 3, 5],
  ['WEB', 'Hero section with product screenshot carousel', 'done', 'high', 1, 5],
  ['API', 'Pagination with opaque cursors on list endpoints', 'done', 'high', 5, 5],
  ['WEB', 'Pricing page layout and plan comparison table', 'done', 'medium', 4, 3],
  ['MOB', 'Offline queue for drafts created without signal', 'done', 'high', 3, 8],
  ['API', 'Idempotency keys for POST requests', 'done', 'urgent', 2, 5],
  ['WEB', 'Replace legacy analytics snippet', 'done', 'low', 5, 1],
  ['MOB', 'Dark mode color pass on settings screens', 'done', 'low', 4, 2],
  ['WEB', 'Customer logos strip with lazy-loaded images', 'done', 'medium', 1, 2],
  ['API', 'Webhook signature verification docs', 'done', 'medium', 0, 2],
  ['MOB', 'Biometric unlock on iOS and Android', 'done', 'high', 3, 5],
  ['WEB', 'Blog index with tag filters', 'done', 'medium', 5, 3],
  ['API', 'OpenAPI spec generated from route schemas', 'done', 'high', 2, 8],
  ['WEB', 'Accessible mobile navigation drawer', 'done', 'high', 1, 3],
  ['MOB', 'Push notification permission primer screen', 'done', 'medium', 4, 2],
  ['API', 'Error envelope with stable machine codes', 'done', 'high', 5, 3],
  ['WEB', 'Contact sales form with spam protection', 'done', 'medium', 5, 3],
  ['MOB', 'Image upload with resumable chunks', 'done', 'urgent', 3, 8],
  ['WEB', 'Lighthouse pass: fonts and image sizes', 'done', 'high', 1, 5],
  ['API', 'Sandbox environment with seeded test keys', 'done', 'high', 2, 5],
  ['MOB', 'Onboarding carousel copy review', 'done', 'low', 0, 1],
  ['WEB', 'Case study template for customer stories', 'done', 'medium', 4, 3],
  ['API', 'SDK quickstart for TypeScript', 'done', 'medium', 5, 3],

  ['WEB', 'Docs search with keyboard shortcut', 'review', 'high', 1, 5],
  ['MOB', 'In-app review prompt after third success', 'review', 'medium', 3, 2],
  ['API', 'Scoped API keys with read-only option', 'review', 'urgent', 2, 5],
  ['WEB', 'Cookie consent banner and preferences', 'review', 'high', 5, 3],
  ['WEB', 'Changelog page fed from release notes', 'doing', 'medium', 5, 3],
  ['WEB', 'Interactive pricing calculator', 'doing', 'high', 1, 5],
  ['MOB', 'Widget for today’s tasks on the home screen', 'doing', 'high', 3, 8],
  ['MOB', 'Settings screen rebuild with sections', 'doing', 'medium', 4, 3],
  ['API', 'Usage metering events to billing', 'doing', 'urgent', 2, 8],
  ['API', 'Webhook retries with exponential backoff', 'doing', 'high', 5, 5],
  ['WEB', 'Localized landing pages for zh-CN and en', 'doing', 'medium', 4, 5],
  ['WEB', 'Footer sitemap and legal links', 'todo', 'low', 5, 1],
  ['WEB', '404 page with search and popular links', 'todo', 'low', 4, 2],
  ['WEB', 'Status page link in header', 'todo', 'medium', 1, 1],
  ['MOB', 'Share sheet for exporting a project summary', 'todo', 'medium', 3, 3],
  ['MOB', 'Accessibility labels on custom controls', 'todo', 'high', 4, 3],
  ['MOB', 'Release checklist for 2.0 store submission', 'todo', 'urgent', 0, 2],
  ['API', 'Deprecation headers for v0 endpoints', 'todo', 'medium', 5, 2],
  ['API', 'Bulk import endpoint for tasks', 'todo', 'high', 2, 8],
  ['API', 'Audit log export as CSV', 'todo', 'medium', null, 3],
  ['WEB', 'Testimonials section A/B test', 'todo', 'low', null, 2],
  ['WEB', 'Migrate blog images to the CDN', 'backlog', 'low', null, 3],
  ['WEB', 'Interactive product tour', 'backlog', 'medium', null, 8],
  ['WEB', 'Partner directory page', 'backlog', 'low', null, null],
  ['MOB', 'Tablet layout for project overview', 'backlog', 'medium', null, 8],
  ['MOB', 'Haptics on drag and drop', 'backlog', 'low', null, 1],
  ['MOB', 'Apple Watch quick capture', 'backlog', 'low', null, null],
  ['API', 'GraphQL gateway spike', 'backlog', 'low', null, 5],
  ['API', 'Per-region data residency', 'backlog', 'high', null, 13],
  ['API', 'Python SDK', 'backlog', 'medium', null, 8],
  ['MOB', 'Calendar sync for due dates', 'backlog', 'medium', null, 5],
]
// How many tasks finished in each of the last eight weeks, oldest first: a team finding its pace.
const doneByWeek = [2, 3, 3, 4, 3, 5, 4, 4]
// Open tasks with deadlines, in days from today (negative: overdue). Index-aligned with open plans.
const openDue = [-3, 2, -1, 5, 4, 9, 1, -6, 3, -2, 6, 12, 8, 14, -4, 1, null, 10, 21, null, 18, null, null, 28, null, null, null, null, null, null, null]
const comments: Record<string, [number, string][]> = {
  'Rate limiter middleware with per-key buckets': [
    [0, 'Let’s start with a token bucket per key and a global ceiling per IP.'],
    [2, 'Bench shows 0.3 ms overhead per request at p99. Good enough?'],
    [0, 'Ship it. Document the 429 body in the error guide.'],
  ],
  'Offline queue for drafts created without signal': [
    [3, 'Using the outbox pattern: drafts get a client id so retries stay idempotent.'],
    [0, 'Please make sure the queue survives an app update.'],
  ],
  'Docs search with keyboard shortcut': [
    [1, 'Ready for review. ⌘K opens it, arrow keys move, Enter follows.'],
    [4, 'Highlight colour is a bit faint on the dark theme, otherwise lovely.'],
  ],
  'Scoped API keys with read-only option': [
    [2, 'Keys now carry a scope list; middleware rejects writes for read-only keys.'],
    [5, 'Can we show the scope in the dashboard list as well?'],
  ],
  'Usage metering events to billing': [
    [0, 'Finance needs the first invoice run on the 1st. This is the blocker.'],
    [2, 'Events are batched every minute; working on replay after outages.'],
  ],
  'Widget for today’s tasks on the home screen': [[3, 'Android version done. iOS needs a timeline provider, halfway there.']],
  'Interactive pricing calculator': [
    [0, 'Sales asked for annual vs monthly toggle on the calculator too.'],
    [1, 'Added. Numbers come from the same plan table as the pricing page.'],
  ],
  'Release checklist for 2.0 store submission': [[0, 'Screenshots in all three sizes are still missing.']],
  'Webhook retries with exponential backoff': [[5, 'Capping at 8 attempts over 24h, then the endpoint is marked failing.']],
  'Localized landing pages for zh-CN and en': [[4, 'Chinese copy is in; waiting on final hero illustration.']],
  'Cookie consent banner and preferences': [[5, 'Banner respects Do Not Track; preferences are stored for 6 months.']],
  'Image upload with resumable chunks': [
    [3, '5 MB chunks with a resume token; tested on a flaky 3G profile.'],
    [0, 'Great work, this was the top support complaint.'],
  ],
  'OpenAPI spec generated from route schemas': [[2, 'Spec is now built in CI and diffed against the published one.']],
  'Accessibility labels on custom controls': [[4, 'VoiceOver reads the swipe actions as “button”. Needs proper labels.']],
  'Bulk import endpoint for tasks': [[2, 'Thinking 1,000 rows per request, validated up front, all-or-nothing.']],
}


/**
 * Eight weeks of a small product team. The seed writes history that already happened, so it sets
 * the columns the triggers own itself (number, position, completion time and events), before the
 * triggers exist. The api tests check the result is exactly what the triggers would have written.
 */
function seed(db: ProjectDatabase, today: Date) {
  const add = (table: string, row: Record<string, unknown>) => insert(db, table, row)
  const rand = random(20261103)
  const now = today.getTime()
  const DAY = 86_400_000
  // Working hours in China (UTC+8), so the timeline reads like a real team's.
  const workTime = (daysAgo: number) => {
    const d = new Date(now - daysAgo * DAY)
    d.setUTCHours(1 + Math.floor(rand() * 9), Math.floor(rand() * 60), Math.floor(rand() * 60), 0)
    return Math.min(d.getTime(), now - 60_000)
  }
  const dayOfMs = (ms: number) => iso(ms).slice(0, 10)

  const members = [
    ['Lin Mei', 'Product lead', '#e5484d'],
    ['Arjun Patel', 'Frontend engineer', '#5e5ce6'],
    ['Sofia Rossi', 'Backend engineer', '#12a594'],
    ['Chen Hao', 'Mobile engineer', '#f76b15'],
    ['Grace Ong', 'Product designer', '#d6409f'],
    ['Noah Kim', 'Full-stack engineer', '#0090ff'],
  ].map(([name, role, color], i) => ({ id: uuid(), created_at: iso(now - 70 * DAY + i * 1000), name, role, color }))
  for (const m of members) add('members', m)
  const projects = {
    WEB: { id: uuid(), name: 'Website relaunch', key: 'WEB', color: '#5e5ce6', description: 'New marketing site, docs search and pricing for the autumn launch.' },
    MOB: { id: uuid(), name: 'Mobile app 2.0', key: 'MOB', color: '#f76b15', description: 'Offline-first rewrite of the iOS and Android apps, shipping before the holidays.' },
    API: { id: uuid(), name: 'Public API', key: 'API', color: '#12a594', description: 'Stable v1 of the REST API, SDKs and developer docs.' },
  }
  for (const [i, p] of Object.values(projects).entries())
    add('projects', { ...p, archived: false, created_at: iso(now - 64 * DAY + i * 1000) })

  type Seeded = {
    id: string
    plan: Plan
    created: number
    events: { kind: string; from: string | null; to: string | null; at: number }[]
    completed: number | null
    due: string | null
    assignee: string | null
  }
  const seeded: Seeded[] = []
  let doneIndex = 0
  let openIndex = 0
  for (const plan of plans) {
    const [, title, status, , assigneeIndex] = plan
    const assignee = assigneeIndex === null ? null : members[assigneeIndex].id
    // Where the task's life ends: its completion, or a recent day for work still open.
    let end: number
    let completed: number | null = null
    let due: string | null
    if (status === 'done') {
      let week = 0
      for (let n = doneIndex++; n >= doneByWeek[week]; week++) n -= doneByWeek[week]
      // Week 7 is the current week: never later than today.
      const weeksAgo = doneByWeek.length - 1 - week
      const weekday = Math.floor(rand() * (weeksAgo === 0 ? Math.max(1, (today.getUTCDay() + 6) % 7 + 1) : 5))
      const monday = now - ((today.getUTCDay() + 6) % 7) * DAY - weeksAgo * 7 * DAY
      end = completed = workTime((now - monday) / DAY - weekday)
      due = rand() < 0.75 ? dayOfMs(completed + Math.round(rand() * 6 - 2) * DAY) : null
    } else {
      end = workTime(rand() * 3)
      const offset = openDue[openIndex++]
      due = offset === null || offset === undefined ? null : dayOfMs(now + offset * DAY)
    }
    const span = status === 'backlog' ? 10 + rand() * 45 : 4 + rand() * 18
    const created = Math.min(end - DAY / 2, workTime((now - end) / DAY + span))
    // The path through the board. Planned work starts in backlog; some of it bounces back
    // from review, the way real reviews do.
    const path: Status[] = []
    const startInBacklog = status === 'backlog' || rand() < 0.55
    for (const s of statuses) {
      if (s === 'backlog' && !startInBacklog) continue
      path.push(s)
      if (s === status) break
    }
    if (statuses.indexOf(status) >= statuses.indexOf('done') && rand() < 0.3) path.splice(path.indexOf('review') + 1, 0, 'doing', 'review')
    const events: Seeded['events'] = [{ kind: 'created', from: null, to: path[0], at: created }]
    const steps = path.length - 1
    let previous = created
    for (let i = 1; i <= steps; i++) {
      const target = created + ((end - created) * i) / steps
      const at = i === steps ? end : Math.max(previous + 60_000, target - rand() * (target - previous) * 0.4)
      events.push({ kind: 'status', from: path[i - 1], to: path[i], at })
      previous = at
      // Assigned when the work is picked up: backlog items have no owner until then.
      if (assignee && startInBacklog && path[i - 1] === 'backlog')
        events.push({ kind: 'assignee', from: null, to: assignee, at: at + 1000 })
    }
    // A few finished tasks changed hands mid-way, so the history shows more than one kind of change.
    if (assignee && status === 'done' && title.length % 4 === 0) {
      const other = members[(assigneeIndex! + 1) % members.length].id
      const moves = events.filter((e) => e.kind === 'status')
      const started = moves.findIndex((e) => e.to === 'doing')
      const first = events.find((e) => e.kind === 'assignee')
      if (first) first.to = other
      events.push({ kind: 'assignee', from: other, to: assignee, at: (moves[started].at + moves[started + 1].at) / 2 })
    }
    events.sort((a, b) => a.at - b.at)
    seeded.push({ id: uuid(), plan, created, events, completed, due, assignee })
  }

  // Numbered in creation order within each project, then placed in each column by priority.
  const ordered = [...seeded].sort((a, b) => a.created - b.created)
  const numbers = new Map<string, number>()
  const counters = new Map<string, number>()
  for (const t of ordered) {
    const next = (counters.get(t.plan[0]) ?? 0) + 1
    counters.set(t.plan[0], next)
    numbers.set(t.id, next)
  }
  const positions = new Map<string, number>()
  for (const key of Object.keys(projects))
    for (const s of statuses) {
      const cells = seeded
        .filter((t) => t.plan[0] === key && t.plan[2] === s)
        .sort((a, b) =>
          s === 'done'
            ? b.completed! - a.completed!
            : priorities.indexOf(a.plan[3]) - priorities.indexOf(b.plan[3]) || numbers.get(a.id)! - numbers.get(b.id)!,
        )
      cells.forEach((t, i) => positions.set(t.id, (i + 1) * POSITION_STEP))
    }

  for (const t of ordered) {
    const [key, title, status, priority, , points] = t.plan
    add('tasks', {
      id: t.id,
      created_at: iso(t.created),
      project_id: projects[key].id,
      number: numbers.get(t.id),
      title,
      description: descriptions[title] ?? '',
      status,
      priority,
      assignee_id: t.assignee,
      points,
      due_on: t.due,
      position: positions.get(t.id),
      completed_at: t.completed === null ? null : iso(t.completed),
    })
    for (const e of t.events)
      add('task_events', { task_id: t.id, kind: e.kind, from_value: e.from, to_value: e.to, at: iso(e.at), created_at: iso(e.at) })
    const notes = comments[title] ?? []
    const last = t.events[t.events.length - 1].at
    for (const [i, [author, body]] of notes.entries()) {
      // Spread across the task's life, after it was created and no later than now.
      const at = Math.min(now - 60_000, t.created + ((Math.max(last, t.created + DAY) - t.created) * (i + 1)) / (notes.length + 1))
      add('comments', { task_id: t.id, author_id: members[author].id, body, created_at: iso(at) })
    }
  }
}

const descriptions: Record<string, string> = {
  'Docs search with keyboard shortcut':
    'Search across guides and API reference from any docs page.\n\n- ⌘K / Ctrl+K opens the palette\n- Results grouped by section\n- Works without JavaScript as a plain search page',
  'Interactive pricing calculator':
    'Let visitors estimate their monthly bill from seats and usage. Must use the same plan table as the pricing page so the numbers never drift.',
  'Usage metering events to billing':
    'Emit one usage event per billable request, batched per minute, so invoices can be generated from the meter instead of the request log.',
  'Scoped API keys with read-only option': 'Keys get a list of scopes. Read-only keys can call GET endpoints only; anything else returns 403 with code key_scope.',
  'Widget for today’s tasks on the home screen': 'Small and medium widget sizes. Tapping a task opens it in the app.',
  'Release checklist for 2.0 store submission':
    'Screenshots, privacy labels, release notes in English and Chinese, phased rollout plan, and a rollback owner.',
  'Rate limiter middleware with per-key buckets': '100 requests per second per key with bursts of 200. Return Retry-After on 429.',
  'Offline queue for drafts created without signal': 'Drafts created offline are queued and sent in order once the device reconnects.',
  'Per-region data residency': 'Customers in the EU and APAC want their data pinned to a region. Needs a design doc before estimating properly.',
  'Bulk import endpoint for tasks': 'Accept CSV or JSON, validate everything before writing, and report row-level errors.',
  'Cookie consent banner and preferences': 'Only load analytics after consent. Preferences reachable from the footer.',
}

export const projects: TemplateHandler = {
  install(db, { now }) {
    for (const sql of TABLES) db.engine.exec(sql)
    describeTables(db, LABELS)
    seed(db, now)
    for (const sql of TRIGGERS) db.engine.exec(sql)
  },
}
