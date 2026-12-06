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
  POSITION_STEP,
  byEventTime,
  column,
  normalizeData,
  normalizeRow,
  projectsTables,
  readStatements,
  statement,
  statuses,
  type ProjectsAction,
  type ProjectsData,
  type Task,
} from '@lovbase/core/projects'

const taskByTitle = (data: ProjectsData, title: string) => data.tasks.find((t) => t.title === title)!
const eventsOf = (data: ProjectsData, task: Task) =>
  data.task_events.filter((e) => e.task_id === task.id).sort(byEventTime)

describe('Project Board template on per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-project-board-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const templates = new TemplatesService(pool, schema, limits, data, db)
  const users: string[] = []
  const ids = new Set<string>()

  async function ref(id: string) {
    const row = (await pool.query('SELECT id, owner_id, read_only FROM lb_projects WHERE id=$1', [id])).rows[0]
    return { id: String(row.id), owner_id: String(row.owner_id), read_only: !!Number(row.read_only) }
  }
  async function fixture() {
    const userId = `projects-test-${randomUUID()}`
    users.push(userId)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [userId, `${userId}@example.invalid`, new Date().toISOString()],
    )
    const created = await templates.create(userId, {
      templateId: 'projects',
      version: 1,
      name: 'Board test',
      locale: 'en',
      requestId: randomUUID(),
    })
    ids.add(created.projectId)
    const data = normalizeData((await templates.readTables(created.projectId, 'projects')) as unknown as ProjectsData)
    const project = (key: string) => data.projects.find((p) => p.key === key)!
    return { id: created.projectId, data, project }
  }
  /** Any statement through the SQL API, the way a copy's `sql()` call reaches it. */
  async function sql(id: string, text: string, params: unknown[] = []) {
    return data.query(await ref(id), text, params, 'app')
  }
  /** Exactly what src/client.ts sends: one statement per action. */
  async function run(id: string, action: ProjectsAction) {
    const { sql: text, params } = statement(action)
    return sql(id, text, params)
  }
  /** Exactly what src/client.ts reads, normalized the way it normalizes. */
  async function read(id: string): Promise<ProjectsData> {
    const tables = await Promise.all(projectsTables.map((t) => sql(id, readStatements[t])))
    return {
      readOnly: (await ref(id)).read_only,
      ...Object.fromEntries(projectsTables.map((t, i) => [t, tables[i].rows.map(normalizeRow)])),
    } as ProjectsData
  }
  const fields = {
    title: 'Write the launch email',
    description: '',
    status: 'todo' as const,
    priority: 'medium' as const,
    assigneeId: null,
    points: 3,
    dueOn: '2026-12-01',
  }
  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id).catch(() => {})
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('seeded board: realistic volume, numbers in order, history consistent with every task', async () => {
    const { data } = await fixture()
    expect(data.readOnly).toBe(false)
    expect(data.members).toHaveLength(6)
    expect(data.projects.map((p) => p.key)).toEqual(['WEB', 'MOB', 'API'])
    expect(data.projects.every((p) => p.archived === false)).toBe(true)
    expect(data.tasks.length).toBeGreaterThanOrEqual(55)
    expect(data.comments.length).toBeGreaterThan(20)
    for (const s of statuses) expect(data.tasks.some((t) => t.status === s)).toBe(true)
    for (const p of data.projects) {
      const numbers = data.tasks.filter((t) => t.project_id === p.id).map((t) => t.number).sort((a, b) => a - b)
      expect(numbers).toEqual(numbers.map((_, i) => i + 1))
    }
    for (const task of data.tasks) {
      const events = eventsOf(data, task)
      // Replay the history: it must arrive exactly at the task's current state.
      expect(events[0].kind).toBe('created')
      expect(events[0].at).toBe(task.created_at)
      let status = events[0].to_value
      const assigneeEvents = events.filter((e) => e.kind === 'assignee')
      let assignee = assigneeEvents.length ? assigneeEvents[0].from_value : task.assignee_id
      let enteredDone: string | null = null
      for (const e of events.slice(1)) {
        if (e.kind === 'status') {
          expect(e.from_value).toBe(status)
          status = e.to_value
          if (status === 'done') enteredDone = e.at
        } else {
          expect(e.kind).toBe('assignee')
          expect(e.from_value).toBe(assignee)
          assignee = e.to_value
        }
        expect(e.at >= task.created_at).toBe(true)
        expect(Date.parse(e.at)).toBeLessThanOrEqual(Date.now())
      }
      expect(status).toBe(task.status)
      expect(assignee).toBe(task.assignee_id)
      expect(task.completed_at).toBe(task.status === 'done' ? enteredDone : null)
    }
    // Eight weeks of completions, so the velocity chart has a full history to draw.
    const weeks = new Set(data.tasks.filter((t) => t.completed_at).map((t) => Math.floor((Date.now() - Date.parse(t.completed_at!)) / (7 * 86_400_000))))
    expect(weeks.size).toBeGreaterThanOrEqual(7)
    expect(data.task_events.some((e) => e.kind === 'assignee' && e.from_value !== null)).toBe(true)
    for (const c of data.comments) expect(c.created_at >= data.tasks.find((t) => t.id === c.task_id)!.created_at).toBe(true)
    // Labels and select options for the table editor.
    const entity = (await projects.get([...ids].at(-1)!)).ir.entities.find((e) => e.dbName === 'tasks')!
    expect(entity.name).toBe('任务')
    expect(entity.fields.find((f) => f.dbName === 'status')?.options).toEqual(statuses)
  })

  test('client statements run through the SQL API; triggers number, stamp and record', async () => {
    const { id, data, project } = await fixture()
    const web = project('WEB')
    const before = data.tasks.filter((t) => t.project_id === web.id)
    const member = data.members[1]
    await run(id, { action: 'create-task', projectId: web.id, ...fields, assigneeId: member.id })
    let now = await read(id)
    expect(now).toEqual(normalizeData((await templates.readTables(id, 'projects')) as unknown as ProjectsData))
    const created = taskByTitle(now, fields.title)
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(created.number).toBe(Math.max(...before.map((t) => t.number)) + 1)
    expect(created.position).toBe(Math.max(...before.filter((t) => t.status === 'todo').map((t) => t.position)) + POSITION_STEP)
    expect(created.completed_at).toBeNull()
    expect(eventsOf(now, created).map((e) => [e.kind, e.to_value])).toEqual([['created', 'todo']])
    expect(eventsOf(now, created)[0].at).toBe(created.created_at)

    // Drag to the top of review, between nothing and the current first card.
    const top = column(now.tasks, web.id, 'review')[0]
    await run(id, { action: 'move-task', taskId: created.id, status: 'review', position: top.position - POSITION_STEP })
    now = await read(id)
    expect(column(now.tasks, web.id, 'review')[0].id).toBe(created.id)
    // Into done: completion stamped. Reordering inside done keeps the original stamp.
    await run(id, { action: 'move-task', taskId: created.id, status: 'done', position: 1.5 })
    now = await read(id)
    const done = taskByTitle(now, fields.title)
    expect(done.completed_at).not.toBeNull()
    expect(done.completed_at).toBe(eventsOf(now, done).at(-1)!.at)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await run(id, { action: 'move-task', taskId: created.id, status: 'done', position: 0.75 })
    now = await read(id)
    expect(taskByTitle(now, fields.title).completed_at).toBe(done.completed_at)
    expect(taskByTitle(now, fields.title).position).toBe(0.75)
    // Back out of done from the drawer: cleared, filed at the bottom of todo, reassigned.
    const other = data.members[2]
    await run(id, { action: 'update-task', taskId: created.id, ...fields, title: 'Write the launch email v2', assigneeId: other.id })
    now = await read(id)
    const reopened = taskByTitle(now, 'Write the launch email v2')
    expect(reopened.completed_at).toBeNull()
    expect(column(now.tasks, web.id, 'todo').at(-1)!.id).toBe(created.id)
    expect(eventsOf(now, reopened).map((e) => [e.kind, e.from_value, e.to_value])).toEqual([
      ['created', null, 'todo'],
      ['status', 'todo', 'review'],
      ['status', 'review', 'done'],
      ['status', 'done', 'todo'],
      ['assignee', member.id, other.id],
    ])
    // A title-only edit records nothing.
    await run(id, { action: 'update-task', taskId: created.id, ...fields, title: 'Launch email', assigneeId: other.id })
    now = await read(id)
    expect(eventsOf(now, taskByTitle(now, 'Launch email'))).toHaveLength(5)

    await run(id, { action: 'add-comment', taskId: created.id, authorId: member.id, body: '  Looks good  ' })
    now = await read(id)
    expect(now.comments.find((c) => c.task_id === created.id)?.body).toBe('Looks good')

    // Squeezed neighbours are spaced out again in one statement, keeping their order.
    const todo = column(now.tasks, web.id, 'todo').map((t) => t.id)
    await run(id, { action: 'rebalance-column', projectId: web.id, status: 'todo' })
    now = await read(id)
    expect(column(now.tasks, web.id, 'todo').map((t) => t.id)).toEqual(todo)
    expect(column(now.tasks, web.id, 'todo').map((t) => t.position)).toEqual(todo.map((_, i) => (i + 1) * POSITION_STEP))

    // Deleting takes the comments and history with it.
    await run(id, { action: 'delete-task', taskId: created.id })
    now = await read(id)
    expect(now.tasks.some((t) => t.id === created.id)).toBe(false)
    expect(now.comments.some((c) => c.task_id === created.id)).toBe(false)
    expect(now.task_events.some((e) => e.task_id === created.id)).toBe(false)

    await run(id, { action: 'save-project', name: 'Design system', key: 'DS', description: '', color: '#8E4EC6', archived: false })
    now = await read(id)
    const ds = now.projects.find((p) => p.key === 'DS')!
    expect(ds.color).toBe('#8e4ec6')
    expect(ds.archived).toBe(false)
    await run(id, { action: 'create-task', projectId: ds.id, ...fields })
    now = await read(id)
    expect(now.tasks.find((t) => t.project_id === ds.id)?.number).toBe(1)
    expect(now.tasks.find((t) => t.project_id === ds.id)?.position).toBe(POSITION_STEP)
    await run(id, { action: 'save-project', id: ds.id, name: 'Design system', key: 'DS', description: 'Shelved', color: '#8e4ec6', archived: true })
    expect((await read(id)).projects.find((p) => p.key === 'DS')!.archived).toBe(true)
    await expect(run(id, { action: 'create-task', projectId: ds.id, ...fields })).rejects.toThrow('project_archived')
    await expect(run(id, { action: 'save-project', name: 'Again', key: 'WEB', description: '', color: '#8e4ec6', archived: false })).rejects.toThrow(
      'UNIQUE constraint failed: projects.key',
    )
    // A departed member leaves the task unassigned, and the history says so.
    const assigned = now.tasks.find((t) => t.assignee_id === now.members[5].id && t.status !== 'done')!
    await sql(id, 'DELETE FROM members WHERE id = $1', [now.members[5].id])
    now = await read(id)
    expect(now.tasks.find((t) => t.id === assigned.id)!.assignee_id).toBeNull()
    expect(eventsOf(now, assigned).at(-1)).toMatchObject({ kind: 'assignee', from_value: assigned.assignee_id, to_value: null })
  })

  test('a burst of inserts into one project gets distinct, consecutive numbers', async () => {
    const { id, data, project } = await fixture()
    const api = project('API')
    const start = Math.max(...data.tasks.filter((t) => t.project_id === api.id).map((t) => t.number))
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => run(id, { action: 'create-task', projectId: api.id, ...fields, title: `Burst ${i}` })),
    )
    const now = await read(id)
    const burst = now.tasks.filter((t) => t.title.startsWith('Burst ')).map((t) => t.number).sort((a, b) => a - b)
    expect(burst).toEqual(Array.from({ length: 12 }, (_, i) => start + 1 + i))
    const positions = now.tasks.filter((t) => t.title.startsWith('Burst ')).map((t) => t.position)
    expect(new Set(positions).size).toBe(12)
  }, 20000)

  test('the database rejects what the board would never write', async () => {
    const { id, data, project } = await fixture()
    const web = project('WEB')
    const task = data.tasks.find((t) => t.status === 'doing')!
    const write = (text: string, params: unknown[] = []) => sql(id, text, params)
    const insert = (name: string, value: unknown) => write(`INSERT INTO tasks(project_id, title, ${name}) VALUES($1, 'x', $2)`, [web.id, value])
    await expect(insert('status', 'blocked')).rejects.toThrow('CHECK constraint failed')
    await expect(insert('priority', 'critical')).rejects.toThrow('CHECK constraint failed')
    await expect(insert('points', 4)).rejects.toThrow('CHECK constraint failed')
    await expect(insert('due_on', '2026/12/01')).rejects.toThrow('CHECK constraint failed')
    await expect(insert('due_on', '2026-02-30')).rejects.toThrow('CHECK constraint failed')
    await expect(write(`INSERT INTO tasks(project_id, title) VALUES($1, '   ')`, [web.id])).rejects.toThrow('CHECK constraint failed')
    await expect(write(`INSERT INTO tasks(project_id, title) VALUES('nope', 'x')`)).rejects.toThrow('FOREIGN KEY constraint failed')
    await expect(write(`INSERT INTO projects(name, key) VALUES('Lower', 'web2')`)).rejects.toThrow('CHECK constraint failed')
    await expect(write(`INSERT INTO projects(name, key) VALUES('Long', 'ABCDEFG')`)).rejects.toThrow('CHECK constraint failed')
    await expect(write(`INSERT INTO projects(name, key, color) VALUES('Red', 'RED', 'red')`)).rejects.toThrow('CHECK constraint failed')
    await expect(write(`INSERT INTO projects(name, key) VALUES('Duplicate', 'WEB')`)).rejects.toThrow('UNIQUE constraint failed')
    await expect(write(`INSERT INTO members(name) VALUES('  ')`)).rejects.toThrow('CHECK constraint failed')
    await expect(write(`INSERT INTO comments(task_id, body) VALUES($1, ' ')`, [task.id])).rejects.toThrow('CHECK constraint failed')
    // Identity is fixed and numbers are the database's; a hand-written completion time is overwritten.
    await expect(write(`UPDATE tasks SET number = 999 WHERE id = $1`, [task.id])).rejects.toThrow('task_identity_locked')
    await expect(write(`UPDATE tasks SET number = NULL WHERE id = $1`, [task.id])).rejects.toThrow('task_identity_locked')
    await expect(write(`UPDATE tasks SET project_id = $2 WHERE id = $1`, [task.id, project('MOB').id])).rejects.toThrow('task_identity_locked')
    await expect(write(`INSERT INTO tasks(project_id, title, number) VALUES($1, 'Forged', 1)`, [web.id])).rejects.toThrow('task_identity_locked')
    await expect(write(`UPDATE tasks SET position = NULL WHERE id = $1`, [task.id])).rejects.toThrow('invalid_position')
    await write(`INSERT INTO tasks(project_id, title, completed_at) VALUES($1, 'Forged', '2020-01-01')`, [web.id])
    await write(`INSERT INTO tasks(project_id, title, status, completed_at) VALUES($1, 'Forged done', 'done', '2020-01-01')`, [web.id])
    await write(`UPDATE tasks SET completed_at = '2020-01-01' WHERE id = $1`, [task.id])
    const doneTask = data.tasks.find((t) => t.status === 'done')!
    await write(`UPDATE tasks SET completed_at = NULL WHERE id = $1`, [doneTask.id])
    await write(`UPDATE tasks SET completed_at = '2020-01-01', title = 'Renamed' WHERE id = $1`, [doneTask.id])
    let now = await read(id)
    expect(taskByTitle(now, 'Forged').completed_at).toBeNull()
    expect(taskByTitle(now, 'Forged').number).toBe(Math.max(...data.tasks.filter((t) => t.project_id === web.id).map((t) => t.number)) + 1)
    expect(taskByTitle(now, 'Forged done').completed_at! > '2020-01-02').toBe(true)
    expect(now.tasks.find((t) => t.id === task.id)!.completed_at).toBeNull()
    expect(now.tasks.find((t) => t.id === doneTask.id)!.completed_at).toBe(doneTask.completed_at)
    // History is append-only and written only by the triggers.
    const event = data.task_events.find((e) => e.task_id === task.id)!
    await expect(write(`UPDATE task_events SET to_value = 'done' WHERE id = $1`, [event.id])).rejects.toThrow('history_append_only')
    await expect(write(`DELETE FROM task_events WHERE id = $1`, [event.id])).rejects.toThrow('history_append_only')
    await expect(write(`INSERT INTO task_events(task_id, kind) VALUES($1, 'status')`, [task.id])).rejects.toThrow('history_append_only')
    await expect(write(`INSERT INTO _lovbase_task_history_gate(open) VALUES(1)`)).rejects.toThrow('managed by Lovbase')
    // The client checks first, with the same rules.
    expect(() => statement({ action: 'create-task', projectId: web.id, ...fields, points: 4 })).toThrow('invalid_points')
    expect(() => statement({ action: 'create-task', projectId: web.id, ...fields, dueOn: '2026-02-30' })).toThrow('invalid_date')
    now = await read(id)
    expect(now.tasks).toHaveLength(data.tasks.length + 2)
    expect(now.task_events).toHaveLength(data.task_events.length + 2)
  })

  test('the gallery demo is read-only and reads back typed values', async () => {
    const demoId = await templates.ensureDemo('projects')
    const demo = (await templates.readTables(demoId, 'projects')) as unknown as ProjectsData
    expect(demo.readOnly).toBe(true)
    expect(demo.tasks.length).toBeGreaterThan(50)
    for (const t of demo.tasks) {
      expect(typeof t.number).toBe('number')
      expect(typeof t.position).toBe('number')
      expect(t.points === null || typeof t.points === 'number').toBe(true)
      expect(t.completed_at === null || t.completed_at.endsWith('Z')).toBe(true)
    }
    expect(typeof demo.task_events[0].at).toBe('string')
    // The copy's client sees the same rows the gallery does, and knows it may not write.
    expect(await read(demoId)).toEqual(normalizeData(demo))
    const task = demo.tasks[0]
    await expect(run(demoId, { action: 'move-task', taskId: task.id, status: 'done', position: 1 })).rejects.toThrow('read_only')
    await expect(sql(demoId, `INSERT INTO comments(task_id, body) VALUES($1, 'hi')`, [task.id])).rejects.toThrow('read_only')
  })
})
