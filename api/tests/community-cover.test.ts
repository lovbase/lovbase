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
import { AppsService } from '../src/modules/apps/apps.service'
import { PART_CHARS } from '../src/modules/apps/source-store'
import { CommunityTemplatesService, writeTemplateFiles } from '../src/modules/templates/community.service'
import type { StorageService } from '../src/modules/storage/storage.service'

/** A 1×1 PNG: the smallest thing that passes the signature check. */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/** Object storage as a map, so the test can see what was written and what was swept. */
function memoryStorage() {
  const objects = new Map<string, Uint8Array>()
  const storage = {
    enabled: true,
    objects,
    async put(key: string, bytes: Uint8Array) { objects.set(key, bytes) },
    async delete(key: string) { objects.delete(key) },
    async list(prefix: string) { return [...objects.keys()].filter((k) => k.startsWith(prefix)) },
    async deletePrefix(prefix: string) { for (const k of objects.keys()) if (k.startsWith(prefix)) objects.delete(k); return 0 },
  }
  return storage as typeof storage & StorageService
}

describe('community templates on the platform database + per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-community-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const apps = new AppsService(pool, schema, limits)
  const storage = memoryStorage()
  const community = new CommunityTemplatesService(pool, schema, projects, apps, data, storage)
  const userIds: string[] = []
  const projectIds: string[] = []

  async function user() {
    const id = `community-test-${randomUUID()}`
    userIds.push(id)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$2,$3,\'pro\',$4,$4)',
      [id, '', `${id}@example.invalid`, new Date().toISOString()],
    )
    return id
  }
  const userId = `cover-test-${randomUUID()}`

  async function published(cover: string | null, owner = userId) {
    const project = await projects.create(owner)
    projectIds.push(project.id)
    const app = await apps.create(project.id, 'Cover test')
    const id = 't' + randomUUID().slice(0, 11)
    await pool.query(
      `INSERT INTO lb_community_templates(id,owner_id,project_id,app_id,name,ir,files,cover_url,status)
       VALUES($1,$2,$3,$4,'Cover test','{}','[]',$5,'approved')`,
      [id, owner, project.id, app.id, cover],
    )
    const coverOf = async () =>
      (await pool.query('SELECT cover_url FROM lb_community_templates WHERE id=$1', [id])).rows[0].cover_url
    const row = async () => (await pool.query('SELECT cover_url, status, featured FROM lb_community_templates WHERE id=$1', [id])).rows[0]
    return { project, app, id, coverOf, row }
  }

  beforeAll(async () => {
    await schema.ready()
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [userId, `${userId}@example.invalid`, new Date().toISOString()],
    )
    userIds.push(userId)
  }, 30000)
  afterAll(async () => {
    for (const id of projectIds) await projects.remove(id).catch(() => {})
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('a template published before its app had a cover gets the cover once it is taken', async () => {
    const { project, app, coverOf } = await published(null)
    expect(await coverOf()).toBeNull()
    await apps.markCovered(app.id)
    expect(await coverOf()).toBe(`/api/files/public/thumb/${project.id}/${app.id}.png`)
  })

  test('a template that already has a cover keeps it', async () => {
    const { app, coverOf } = await published('/api/files/custom.png')
    await apps.markCovered(app.id)
    expect(await coverOf()).toBe('/api/files/custom.png')
  })

  test("an owner's uploaded cover replaces the screenshot and goes back to review", async () => {
    const { id, row } = await published('/api/files/public/thumb/p/black.png')
    await pool.query('UPDATE lb_community_templates SET featured=1 WHERE id=$1', [id])
    const first = await community.setCover({ id: userId, isAdmin: false }, id, PNG)
    expect(first.coverUrl).toStartWith(`/api/files/public/template/${id}/cover-`)
    expect(await row()).toMatchObject({ cover_url: first.coverUrl, status: 'pending', featured: 0 })
    // A second upload gets a new URL — covers are served immutable — and the first is swept.
    const second = await community.setCover({ id: userId, isAdmin: false }, id, PNG)
    expect(second.coverUrl).not.toBe(first.coverUrl)
    expect(await storage.list(`public/template/${id}/`)).toEqual([second.coverUrl.replace('/api/files/', '')])
  })

  test("an admin's upload keeps the template live", async () => {
    const { id, row } = await published(null)
    await community.setCover({ id: 'someone-else', isAdmin: true }, id, PNG)
    expect((await row()).status).toBe('approved')
  })

  test('nobody else can change the cover, and only real images are accepted', async () => {
    const { id } = await published(null)
    await expect(community.setCover({ id: 'someone-else', isAdmin: false }, id, PNG)).rejects.toThrow('Not your template')
    await expect(community.setCover({ id: userId, isAdmin: false }, id, 'data:image/svg+xml;base64,PHN2Zz4=')).rejects.toThrow()
  })

  test('resubmitting the app keeps an uploaded cover instead of the screenshot', async () => {
    const { project, app, id, row } = await published(null)
    await apps.saveSnapshot(app.id, [{ path: 'index.html', content: '<p>hi</p>' }])
    await apps.markPublished(app.id)
    await apps.markCovered(app.id)
    const { coverUrl } = await community.setCover({ id: userId, isAdmin: false }, id, PNG)
    expect(await community.publish(userId, { projectId: project.id, appId: app.id, name: 'Cover test v2' })).toEqual({ id })
    expect((await row()).cover_url).toBe(coverUrl)
    expect((await row()).status).toBe('pending')
  })

  test('publish snapshots schema and source; review; remix recreates both without rows', async () => {
    const owner = await user()
    const project = await projects.create(owner)
    projectIds.push(project.id)
    const ref = { id: project.id, owner_id: owner, read_only: false }
    await data.batch(ref, [
      { sql: `CREATE TABLE customers (id TEXT PRIMARY KEY, created_at TEXT, name TEXT NOT NULL, tier TEXT)` },
      { sql: `CREATE TABLE orders (id TEXT PRIMARY KEY, created_at TEXT, customer_id TEXT REFERENCES customers(id), total REAL)` },
      { sql: `CREATE INDEX orders_customer ON orders(customer_id)` },
      { sql: `INSERT INTO _lovbase_meta(table_name,column_name,label,options) VALUES ('customers','','客户',NULL), ('customers','tier','等级','["gold","silver"]')` },
      { sql: `INSERT INTO customers(id,name,tier) VALUES ('c1','Private Person','gold')` },
    ], 'owner')
    const big = 'x'.repeat(PART_CHARS * 2 + 17)
    const files = [{ path: 'src/main.ts', content: 'export {}' }, { path: 'public/big.txt', content: big }]
    await apps.saveSnapshot(project.id, files)
    await expect(community.publish(owner, { projectId: project.id, appId: project.id, name: 'Shop' })).rejects.toThrow('Publish the app first')
    await apps.markPublished(project.id)
    await expect(community.publish(userId, { projectId: project.id, appId: project.id, name: 'Shop' })).rejects.toThrow('Not your project')
    const { id } = await community.publish(owner, { projectId: project.id, appId: project.id, name: 'Shop', tags: ['CRM', 'crm'], categoryId: 'commerce' })

    // Large content lives in parts, not in the row.
    const stored = (await pool.query('SELECT length(files) n, ddl FROM lb_community_templates WHERE id=$1', [id])).rows[0]
    expect(Number(stored.n)).toBeLessThan(1000)
    expect(stored.ddl).toContain('CREATE INDEX')
    expect(Number((await pool.query('SELECT count(*) n FROM lb_community_template_parts WHERE template_id=$1', [id])).rows[0].n)).toBe(3)

    const mine = await community.forApp(owner, project.id)
    expect(mine).toMatchObject({ id, name: 'Shop', status: 'pending', tags: ['crm'], tables: 2, featured: false, categoryId: 'commerce', author: owner.split('@')[0] })
    expect((await community.gallery()).some((t) => t.id === id)).toBe(false)
    await expect(community.use(userId, id, 'Nope', randomUUID())).rejects.toThrow('Template not found')
    await expect(community.decide(id, 'admin@x', { featured: true })).rejects.toThrow('Approve the template before featuring it')
    await community.decide(id, 'admin@x', { status: 'approved' })
    await community.decide(id, 'admin@x', { featured: true, tags: [' Shop ', 'shop', 'B2B'] })
    expect((await community.review('approved')).find((t) => t.id === id)).toMatchObject({ featured: true, tags: ['shop', 'b2b'] })
    expect((await community.gallery())[0].id).toBe(id)
    expect((await community.get(id)).liveSlug).toBeNull()

    const remixer = await user()
    const requestId = randomUUID()
    const { projectId } = await community.use(remixer, id, 'My shop', requestId)
    projectIds.push(projectId)
    expect(await community.use(remixer, id, 'My shop', requestId)).toEqual({ projectId })
    expect((await community.get(id)).uses).toBe(1)
    const copy = await projects.get(projectId)
    expect(copy.owner_id).toBe(remixer)
    expect(copy.name).toBe('My shop')
    expect(copy.ddl).toContain('CREATE INDEX orders_customer')
    const customers = copy.ir.entities.find((e) => e.dbName === 'customers')!
    expect(customers.name).toBe('客户')
    expect(customers.fields.find((f) => f.dbName === 'tier')).toMatchObject({ name: '等级', type: 'select', options: ['gold', 'silver'] })
    expect(copy.ir.entities.find((e) => e.dbName === 'orders')!.fields.find((f) => f.dbName === 'customer_id')?.type).toBe('link')
    // Templates never carry rows.
    expect((await data.query({ ...copy }, 'SELECT count(*) AS n FROM customers', [], 'owner')).rows[0].n).toBe(0)
    expect(await apps.loadSnapshot(projectId)).toEqual(files)

    // Withdrawing takes the parts with it.
    await community.withdraw(owner, id)
    expect(Number((await pool.query('SELECT count(*) n FROM lb_community_template_parts WHERE template_id=$1', [id])).rows[0].n)).toBe(0)
  })

  test('a template published before the move (IR only, migrated) still remixes', async () => {
    const owner = await user()
    const project = await projects.create(owner)
    projectIds.push(project.id)
    const ir = {
      version: 1, appName: 'Old', entities: [
        { id: 'e_order', name: '订单', dbName: 'orders', fields: [
          { id: 'f1', name: '客户', dbName: 'customer', type: 'link', linkTo: 'e_cust', required: false },
          { id: 'f2', name: '金额', dbName: 'amount', type: 'number', required: false },
          { id: 'f3', name: '已付', dbName: 'paid', type: 'boolean', required: false },
        ] },
        { id: 'e_cust', name: '客户', dbName: 'customers', fields: [
          { id: 'f4', name: '名字', dbName: 'name', type: 'text', required: true },
          { id: 'f5', name: '状态', dbName: 'status', type: 'select', options: ['new', 'vip'], required: false },
          { id: 'f6', name: '生日', dbName: 'born', type: 'date', required: false },
        ] },
      ],
    }
    const id = 't' + randomUUID().slice(0, 11)
    // As the migration copies it: the row first, then its files into the parted layout.
    await pool.query(
      `INSERT INTO lb_community_templates(id,owner_id,project_id,app_id,name,ir,files,status) VALUES($1,$2,$3,$3,'Old',$4,'[]','approved')`,
      [id, owner, project.id, JSON.stringify(ir)],
    )
    const files = [{ path: 'src/App.tsx', content: 'y'.repeat(PART_CHARS + 1) }, { path: 'logo.png', content: 'iVBORw0KGgo=', encoding: 'base64' as const }]
    await writeTemplateFiles(pool, id, files)
    expect((await community.gallery()).find((t) => t.id === id)?.tables).toBe(2)

    const remixer = await user()
    const { projectId } = await community.use(remixer, id, 'Remixed', randomUUID())
    projectIds.push(projectId)
    const copy = await projects.get(projectId)
    const orders = copy.ir.entities.find((e) => e.dbName === 'orders')!
    expect(orders.name).toBe('订单')
    expect(orders.fields.find((f) => f.dbName === 'customer')).toMatchObject({ type: 'link', linkTo: 'customers', name: '客户' })
    expect(copy.ir.entities.find((e) => e.dbName === 'customers')!.fields.find((f) => f.dbName === 'status')).toMatchObject({ type: 'select', options: ['new', 'vip'] })
    await data.query(copy, `INSERT INTO customers(name) VALUES ('a')`, [], 'owner')
    const row = (await data.query(copy, 'SELECT id, created_at FROM customers', [], 'owner')).rows[0]
    expect(String(row.id)).toMatch(/^[0-9a-f-]{36}$/)
    expect(await apps.loadSnapshot(projectId)).toEqual(files)
  })

  test('a failed remix leaves no project behind', async () => {
    const owner = await user()
    const id = 't' + randomUUID().slice(0, 11)
    await pool.query(
      `INSERT INTO lb_community_templates(id,owner_id,app_id,name,ir,ddl,files,status) VALUES($1,$2,$3,'Broken','{}','CREATE TABLE broken (',  '[]','approved')`,
      [id, owner, 'b' + randomUUID().slice(0, 11)],
    )
    const remixer = await user()
    await expect(community.use(remixer, id, 'x', randomUUID())).rejects.toThrow()
    expect(Number((await pool.query('SELECT count(*) n FROM lb_projects WHERE owner_id=$1', [remixer])).rows[0].n)).toBe(0)
  })
})
