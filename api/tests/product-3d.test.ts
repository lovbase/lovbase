import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { PLANS } from '@lovbase/core/plans'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import type { AppMembersService } from '../src/modules/members/members.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { TemplatesService } from '../src/modules/templates/templates.service'
import { Product3dService } from '../src/modules/templates/product-3d.service'
import { resolveWorkspace } from '../src/http/kit'
import type { AccessService } from '../src/modules/auth/access.service'
import { QuotaExceeded } from '../src/common/errors'

const headers = (bearer?: string) => new Headers(bearer ? { authorization: `Bearer ${bearer}` } : {})

describe('3D template on the platform database + per-project SQLite', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-product3d-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const templates = new TemplatesService(pool, schema, limits, data, db)
  const service = new Product3dService(pool, schema, data)
  const users: string[] = []
  const ids = new Set<string>()
  async function user() {
    const id = `studio-test-${randomUUID()}`
    users.push(id)
    await pool.query(
      'INSERT INTO "user"(id,name,email,plan,"createdAt","updatedAt") VALUES($1,$1,$2,\'pro\',$3,$3)',
      [id, `${id}@example.invalid`, new Date().toISOString()],
    )
    return id
  }
  async function fixture(locale: 'zh' | 'en' = 'zh') {
    const userId = await user()
    const created = await templates.create(userId, { templateId: 'product-3d', version: 1, name: 'Studio test', locale, requestId: randomUUID() })
    ids.add(created.projectId)
    const state = await service.read(created.projectId)
    const selection = {
      productId: state.products[0]!.id,
      optionIds: ['seat', 'frame'].map((part) => state.product_options.find((o) => o.part === part)!.id),
      quantity: 6,
    }
    return { id: created.projectId, userId, appId: created.appId, data: state, selection }
  }
  const command = (id: string, input: Record<string, unknown>) => service.command(id, { requestId: randomUUID(), ...input })
  beforeAll(() => schema.ready(), 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id).catch(() => {})
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('creates source with dependencies and typed sample data', async () => {
    const { appId, data: state } = await fixture('en')
    expect(state.products).toHaveLength(1)
    expect(state.product_options).toHaveLength(7)
    expect(state.configurations).toHaveLength(2)
    expect(state.inquiries).toHaveLength(2)
    expect(typeof state.products[0]!.price_cents).toBe('number')
    expect(state.product_options[0]!.enabled).toBe(true)
    expect(state.inquiries[0]!.snapshot.currency).toBe('USD')
    const files = JSON.parse((await pool.query('SELECT files FROM lb_app_files WHERE app_id=$1', [appId])).rows[0].files) as Array<{ path: string; content: string }>
    expect(files.some((f) => f.path === 'src/ChairScene.tsx')).toBe(true)
    expect(JSON.parse(files.find((f) => f.path === 'package.json')!.content).dependencies.three).toBeTruthy()
    expect(JSON.stringify(files)).not.toContain('@lovbase/core/product-3d')
    expect(files.find((f) => f.path === 'src/template-config.ts')?.content).toContain("'en'")
  })

  test('save, update and delete designs; retries apply once', async () => {
    const { id, selection } = await fixture()
    const input = { action: 'save-configuration', name: 'Dining', ...selection, requestId: randomUUID() }
    const a = await service.command(id, input)
    expect(await service.command(id, input)).toEqual(a)
    let state = await service.read(id)
    expect(state.configurations).toHaveLength(3)
    await command(id, { ...selection, action: 'save-configuration', id: a.id, name: 'Updated', quantity: 8 })
    state = await service.read(id)
    expect(state.configurations.find((c) => c.id === a.id)?.quantity).toBe(8)
    await expect(service.command(id, { ...input, quantity: 2 })).rejects.toThrow('request_conflict')
    await command(id, { action: 'delete-configuration', id: a.id })
    state = await service.read(id)
    expect(state.configurations).toHaveLength(2)
    expect(state.configuration_items.some((i) => i.configuration_id === a.id)).toBe(false)
  })

  test('account quota rejects writes before they reach the database', async () => {
    const { id, data: before, selection } = await fixture()
    const input = { action: 'save-configuration', name: 'Quota', ...selection, requestId: randomUUID() }
    const quota = spyOn(limits, 'assertAccount').mockRejectedValueOnce(new QuotaExceeded('Account storage quota reached'))
    try {
      await expect(service.command(id, input)).rejects.toThrow('Account storage quota reached')
    } finally {
      quota.mockRestore()
    }
    expect((await service.read(id)).configurations).toEqual(before.configurations)
    await service.command(id, input)
    expect((await service.read(id)).configurations).toHaveLength(3)
  })

  test('expired Pro uses Free project limits when copying the template', async () => {
    const { id, userId } = await fixture()
    for (let n = 1; n < PLANS.free.projects!; n++) ids.add((await projects.create(userId)).id)
    await pool.query(`UPDATE "user" SET stripe_subscription_id='sub_expired',stripe_paid_until=$2 WHERE id=$1`, [userId, new Date(Date.now() - 1000).toISOString()])
    await expect(
      templates.create(userId, { templateId: 'product-3d', version: 1, name: 'Over limit', locale: 'zh', requestId: randomUUID() }),
    ).rejects.toThrow('Project limit reached')
    expect((await service.read(id)).products).toHaveLength(1)
  })

  test('server pricing ignores tampered totals; other templates are not found', async () => {
    const { id, data: state, selection } = await fixture()
    const result = await command(id, {
      action: 'create-inquiry', contact: 'A', contactInfo: 'a@example.invalid', notes: '', ...selection, total_cents: 1,
    })
    const product = state.products[0]!
    const chosen = selection.optionIds.map((o) => state.product_options.find((x) => x.id === o)!)
    expect(result.quote!.total_cents).toBe((product.price_cents + chosen[0]!.price_cents + chosen[1]!.price_cents) * 6)
    await expect(service.read(await templates.ensureDemo('inventory'))).rejects.toThrow('product_3d_not_found')
  })

  test('the demo is read-only', async () => {
    const demo = await templates.ensureDemo('product-3d')
    const state = await service.read(demo)
    expect(state.readOnly).toBe(true)
    await expect(command(demo, { action: 'inquiry-status', id: state.inquiries[0]!.id, status: 'completed' })).rejects.toThrow('read_only')
  })

  test('workspace guard rejects anonymous requests and tokens from another workspace', async () => {
    const a = await fixture()
    const b = await fixture()
    const token = (await pool.query('SELECT api_token FROM lb_projects WHERE id=$1', [a.id])).rows[0].api_token
    const access = { currentUser: async () => null } as unknown as AccessService
    const members = { session: async () => null, byAppToken: async () => null } as unknown as AppMembersService
    const deps = { projects, access, limits: { allowRequest: () => true } as unknown as LimitsService, members }
    await expect(resolveWorkspace(a.id, headers(), deps)).rejects.toThrow('missing Authorization')
    await expect(resolveWorkspace(b.id, headers(token), deps)).rejects.toThrow('invalid token')
    expect((await resolveWorkspace(a.id, headers(token), deps)).project.id).toBe(a.id)
  })
})
