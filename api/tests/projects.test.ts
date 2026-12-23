import { addPerson, alone } from './fixtures/person'
import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PLANS } from '@lovbase/core/plans'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localPool } from '@lovbase/core/platformdb/local'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { FoldersService } from '../src/modules/projects/folders.service'
import { ConversationService } from '../src/modules/projects/conversation.service'
import { AppsService } from '../src/modules/apps/apps.service'

// Projects, apps and conversations on the platform database (SQLite): the values come back as the
// rest of the code expects them — `ir` an object, flags booleans, times Dates — whatever SQLite stores.
describe('projects on the platform database', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-projects-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const folders = new FoldersService(pool, schema)
  const conversation = new ConversationService(pool, schema)
  const apps = new AppsService(pool, schema, limits)
  let serial = 0
  async function user(plan = 'pro') {
    const id = `projects-test-${++serial}`
    await addPerson(pool, id, { plan })
    return id
  }
  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('every loader returns ir parsed, flags as booleans and times as Dates', async () => {
    const owner = await user()
    const created = await projects.create(alone(owner))
    expect(created.ir.entities).toEqual([])
    expect(created.read_only).toBe(false)
    expect(created.created_at).toBeInstanceOf(Date)
    await projects.setReadOnly(created.id, true)
    await projects.setShareToken(created.id, 'share-' + created.id)
    await folders.starProject(owner, created.id, true)
    for (const p of [
      await projects.get(created.id),
      (await projects.findByApiToken(created.api_token))!,
      (await projects.findByShareToken('share-' + created.id))!,
      (await projects.listFor(owner))[0]!,
    ]) {
      expect(p.id).toBe(created.id)
      expect(Array.isArray(p.ir.entities)).toBe(true)
      expect(p.read_only).toBe(true)
      expect(p.starred).toBe(true)
      expect(p.updated_at).toBeInstanceOf(Date)
    }
    await projects.log(created.id, 'user', { message: 'hi' })
    expect((await projects.history(created.id))[0]!.content).toEqual({ message: 'hi' })
  })

  test('the plan caps project creation, even when requests race', async () => {
    const owner = await user('free')
    const results = await Promise.allSettled(Array.from({ length: PLANS.free.projects! + 2 }, () => projects.create(alone(owner))))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(PLANS.free.projects!)
    expect(results.some((r) => r.status === 'rejected' && String(r.reason).includes('Project limit'))).toBe(true)
  })

  test('creating a project takes few round trips to the database', async () => {
    // Each statement crosses the network while the person waits and the transaction holds the
    // database: BEGIN, one read that decides, the three rows, COMMIT.
    const owner = await user('free')
    let statements = 0
    const counted: typeof pool = { ...pool, connect: async () => {
      const client = await pool.connect()
      return { release: () => client.release(), query: (sql, params) => { statements++; return client.query(sql, params) } }
    } }
    const p = await new ProjectsService(counted, schema, data, limits).create(alone(owner))
    expect(p.workspace_id).toBe(alone(owner).workspaceId)
    expect(statements).toBe(6)
  })

  test('a workspace out of storage, or paused for maintenance, cannot create a project', async () => {
    const owner = await user('free')
    const { limit } = await limits.usage(alone(owner).workspaceId)
    await pool.query(`INSERT INTO lb_storage_files(key, workspace_id, category, bytes) VALUES ($1, $2, 'attachments', $3)`, [`full:${owner}`, owner, limit + 1])
    await expect(projects.create(alone(owner))).rejects.toThrow('storage quota')
    await limits.forget(`full:${owner}`)

    // Only production has an inventory to wait for.
    const strict = new LimitsService(pool, ConfigService.of({ DATA_DIR: dir }), schema)
    Object.defineProperty((strict as unknown as { cfg: object }).cfg, 'isProduction', { value: true })
    const creating = () => new ProjectsService(pool, schema, data, strict).create(alone(owner))
    const control = (await pool.query('SELECT paused, storage_ready FROM lb_billing_control WHERE id = 1')).rows[0]
    try {
      await pool.query('UPDATE lb_billing_control SET paused = 1, storage_ready = 1 WHERE id = 1')
      await expect(creating()).rejects.toThrow('Maintenance')
      await pool.query('UPDATE lb_billing_control SET paused = 0, storage_ready = 0 WHERE id = 1')
      await expect(creating()).rejects.toThrow('Maintenance')
      await pool.query('UPDATE lb_billing_control SET paused = 0, storage_ready = 1 WHERE id = 1')
      await creating()
    } finally {
      await pool.query('UPDATE lb_billing_control SET paused = $1, storage_ready = $2 WHERE id = 1', [control.paused, control.storage_ready])
    }
  })

  test('refresh writes the database description into ir', async () => {
    const p = await projects.create(alone(await user()))
    await projects.setName(p.id, 'Shop')
    await data.query(p, 'CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT)', [], 'owner')
    const fresh = await projects.get(p.id)
    expect(fresh.ir).toMatchObject({ version: 1, appName: 'Shop' })
    expect(fresh.ir.entities.map((e) => e.dbName)).toContain('products')
    expect(fresh.ddl).toContain('products')
    const listed = (await projects.listFor(p.workspace_id)).find((x) => x.id === p.id)!
    expect(listed.cover_app_id).toBeNull()
    await apps.markCovered(p.id)
    const covered = (await projects.listFor(p.workspace_id)).find((x) => x.id === p.id)!
    expect(covered.cover_app_id).toBe(p.id)
    expect(covered.cover_at).toBeInstanceOf(Date)
  })

  test('app source snapshots round-trip, count toward storage and skip identical saves', async () => {
    const p = await projects.create(alone(await user()))
    const files = [{ path: 'src/App.tsx', content: 'export default 1' }]
    await apps.saveSnapshot(p.id, files)
    await apps.saveSnapshot(p.id, files)
    expect(await apps.loadSnapshot(p.id)).toEqual(files)
    expect(await apps.hasSnapshot(p.id)).toBe(true)
    expect(await apps.versionedSnapshot(p.id)).toEqual({ files, version: 1 })
    await apps.markSnapshotted(p.id, 1)
    expect(await apps.versions(p.id)).toEqual({ sourceVersion: 1, snapshotVersion: 1 })
    const bytes = await pool.query(`SELECT bytes FROM lb_storage_files WHERE key=$1`, ['source:' + p.id])
    expect(bytes.rows[0].bytes).toBe(Buffer.byteLength('export default 1'))
  })

  test('runs: live, quiet and build counting', async () => {
    const a = await projects.create(alone(await user()))
    const b = await projects.create(alone(await user()))
    await conversation.saveChat(a.id, [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }])
    expect(await conversation.getChat(a.id)).toHaveLength(1)
    const run = await conversation.startRun(a.id)
    expect(await conversation.runLive(run)).toBe(true)
    await conversation.saveProgress(a.id, { text: '', steps: [{ tool: 'edit_app', done: false }] })
    expect(await conversation.activeBuilds(b.id)).toBe(1)
    expect(await conversation.activeBuilds(a.id)).toBe(0)
    const live = await conversation.liveRun(a.id)
    expect(live?.id).toBe(run)
    expect(live?.progress?.steps[0]?.tool).toBe('edit_app')
    expect(typeof live?.startedAt).toBe('number')
    await conversation.saveProgress(a.id, { text: '', steps: [{ tool: 'edit_app', done: true }] })
    expect(await conversation.activeBuilds(b.id)).toBe(0)
    // A run nobody has touched for minutes is closed when someone asks about it.
    await pool.query(`UPDATE lb_runs SET touched_at=$2 WHERE project_id=$1`, [a.id, new Date(Date.now() - 5 * 60_000).toISOString()])
    expect(await conversation.runLive(run)).toBe(false)
    expect(await conversation.liveRun(a.id)).toBeNull()
  })
})
