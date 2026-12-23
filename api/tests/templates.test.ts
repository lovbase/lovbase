import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { PLANS } from '@lovbase/core/plans'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quantity } from '@lovbase/core/inventory'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { TemplatesService, DEMO_PROJECT } from '../src/modules/templates/templates.service'
import { InventoryService } from '../src/modules/templates/inventory.service'

describe('template projects on the platform database + per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-templates-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const service = new TemplatesService(pool, schema, limits, data, db)
  const inventory = new InventoryService(pool, schema, data)
  const userIds: string[] = []
  const projectIds = new Set<string>()
  let serial = 0
  async function user(plan = 'pro') {
    const id = 'templates-test-' + randomUUID()
    userIds.push(id)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,$3,$4,$4)',
      [id, `${id}@example.invalid`, plan, new Date().toISOString()],
    )
    return id
  }
  async function remix(userId: string, requestId = randomUUID()) {
    const r = await service.create(userId, { templateId: 'inventory', version: 1, name: `Test ${++serial}`, locale: 'zh', requestId })
    projectIds.add(r.projectId)
    return r.projectId
  }
  const command = (id: string, input: Record<string, unknown>) => inventory.command(id, { requestId: randomUUID(), ...input })
  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    for (const id of projectIds) await projects.remove(id).catch(() => {})
    for (const id of userIds) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('retries create one named, bilingual source copy with its own database', async () => {
    const userId = await user()
    const input = { templateId: 'inventory' as const, version: 1 as const, name: '我的库存', locale: 'zh' as const, requestId: randomUUID() }
    const a = await service.create(userId, input)
    projectIds.add(a.projectId)
    expect(await service.create(userId, input)).toEqual(a)
    await expect(service.create(userId, { ...input, templateId: 'product-3d' })).rejects.toThrow('request_conflict')
    const state = await inventory.read(a.projectId)
    expect(state.products).toHaveLength(30)
    expect(state.readOnly).toBe(false)
    const project = await projects.get(a.projectId)
    expect(project.name).toBe('我的库存')
    // The cached description follows the installed database.
    expect(project.ir.entities.map((e) => e.dbName)).toContain('products')
    expect(project.ddl).toContain('CREATE TABLE')
    const files = JSON.parse((await pool.query('SELECT files FROM lb_app_files WHERE app_id=$1', [a.appId])).rows[0].files)
    expect(files.find((f: any) => f.path === 'src/template-config.ts').content).toContain("'zh'")
    expect(files.find((f: any) => f.path === 'src/InventoryApp.tsx').content).toContain('InventoryApp')
    expect(JSON.stringify(files)).not.toContain(project.api_token)
    const sizes = await pool.query('SELECT category FROM lb_storage_files WHERE project_id=$1 ORDER BY category', [a.projectId])
    expect(sizes.rows.map((r) => r.category)).toEqual(['database', 'source'])
  })

  test('blank and template creation share the plan quota lock', async () => {
    const userId = await user('free')
    const attempts = await Promise.allSettled(
      Array.from({ length: PLANS.free.projects! + 2 }, (_, i) =>
        i % 2
          ? service.create(userId, { templateId: 'inventory', version: 1, name: 'Limit', locale: 'en', requestId: randomUUID() })
          : projects.create(userId).then((p) => ({ projectId: p.id, appId: p.id })),
      ),
    )
    for (const r of attempts) if (r.status === 'fulfilled') projectIds.add(r.value.projectId)
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(PLANS.free.projects!)
  })

  test('a failed install leaves no project, source or database behind', async () => {
    const userId = await user()
    const install = spyOn(data, 'template').mockRejectedValueOnce(new Error('install failed'))
    try {
      await expect(remix(userId)).rejects.toThrow('install failed')
    } finally {
      install.mockRestore()
    }
    expect((await pool.query('SELECT id FROM lb_projects WHERE owner_id=$1', [userId])).rows).toHaveLength(0)
    expect((await pool.query('SELECT key FROM lb_storage_files WHERE user_id=$1', [userId])).rows).toHaveLength(0)
    expect((await pool.query('SELECT 1 FROM lb_template_instances WHERE user_id=$1', [userId])).rows).toHaveLength(0)
    const retry = await remix(userId)
    expect((await inventory.read(retry)).products).toHaveLength(30)
  })

  test('projects have separate databases', async () => {
    const userId = await user()
    const [a, b] = [await remix(userId), await remix(userId)]
    const before = await inventory.read(b)
    const balance = (await inventory.read(a)).balances.find((x) => Number(x.quantity) > 0)!
    await command(a, { action: 'movement', kind: 'shipped', productId: balance.product_id, locationId: balance.location_id, quantity: 1 })
    expect((await inventory.read(b)).balances).toEqual(before.balances)
  })

  test('the demo has no API token and cannot be written', async () => {
    const id = await service.ensureDemo()
    expect(id).toBe(DEMO_PROJECT)
    expect(await Promise.all([service.ensureDemo(), service.ensureDemo()])).toEqual([id, id])
    const state = await inventory.read(id)
    expect(state.readOnly).toBe(true)
    expect(state.products).toHaveLength(30)
    expect((await projects.get(id)).api_token).toBeNull()
    const p = state.balances[0]!
    await expect(
      command(id, { action: 'movement', kind: 'received', productId: p.product_id, locationId: p.location_id, quantity: 1 }),
    ).rejects.toThrow('read_only')
  })

  test('a demo seeded by an older revision of the sample data is rebuilt under the same id', async () => {
    const id = await service.ensureDemo()
    const firstProduct = async () => (await inventory.read(id)).products.map((p) => p.id).sort()[0]
    const before = await firstProduct()
    expect(await service.ensureDemo()).toBe(id)
    expect(await firstProduct()).toBe(before)
    await pool.query('UPDATE lb_template_instances SET seed_revision = 0 WHERE project_id=$1', [id])
    expect(await service.ensureDemo()).toBe(id)
    expect(await firstProduct()).not.toBe(before)
    const row = await pool.query('SELECT seed_revision FROM lb_template_instances WHERE project_id=$1', [id])
    expect(Number(row.rows[0].seed_revision)).toBeGreaterThan(0)
    expect((await inventory.read(id)).readOnly).toBe(true)
  })

  test('seeded stock matches its ledger; replays apply once; errors keep their codes', async () => {
    const id = await remix(await user())
    const state = await inventory.read(id)
    for (const product of state.products) {
      const sum = state.movements
        .filter((m) => m.product_id === product.id)
        .reduce((n, m) => n + (m.kind === 'shipped' ? -Number(m.quantity) : Number(m.quantity)), 0)
      expect(quantity(state, String(product.id))).toBe(sum)
    }
    const balance = state.balances.find((b) => Number(b.quantity) >= 2)!
    const input = { action: 'movement', kind: 'shipped', productId: balance.product_id, locationId: balance.location_id, quantity: 1, requestId: randomUUID() }
    await inventory.command(id, input)
    await inventory.command(id, input)
    expect(quantity(await inventory.read(id), String(balance.product_id), String(balance.location_id))).toBe(Number(balance.quantity) - 1)
    await expect(inventory.command(id, { ...input, quantity: 2 })).rejects.toMatchObject({ message: 'request_conflict', status: 400 })
    await expect(command(id, { ...input, quantity: 1e9, requestId: randomUUID() })).rejects.toThrow('insufficient_stock')
    await expect(command(id, { action: 'bogus' })).rejects.toThrow('invalid_input')
    await expect(inventory.read('anotatemplate1')).rejects.toThrow('inventory_not_found')
  })
})
