import { personalWorkspace } from '../src/modules/workspaces/workspace.types'
import { addPerson, alone } from './fixtures/person'
import 'reflect-metadata'
import { afterAll, beforeAll, describe, test, expect } from 'bun:test'
import { PLANS } from '@lovbase/core/plans'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { writeFile, unlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { ModelMeterService } from '../src/modules/billing/model-meter.service'
import { RatesService } from '../src/modules/billing/rates.service'
import { StorageReconciler } from '../src/modules/storage/storage-reconciler.service'
import { StorageService } from '../src/modules/storage/storage.service'
import { chatAttachmentKey } from '../src/modules/storage/keys'
import { createHash } from 'node:crypto'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { AppsService } from '../src/modules/apps/apps.service'
import { ExportsService } from '../src/modules/entitlements/exports.service'
import { CreditsService } from '../src/modules/credits/credits.service'
import { GenerationService } from '../src/modules/agent/generation.service'
import type { ProjectCtx } from '../src/modules/auth/access.service'

describe('account entitlements on the platform database', () => {
  const pool = localPool(':memory:')
  const cfg = ConfigService.of({
    DATA: 'local',
    DATA_DIR: join(tmpdir(), 'lovbase-entitlements-' + randomUUID()),
  })
  const schema = new SchemaService(pool),
    limits = new LimitsService(pool, cfg, schema),
    db = new ProjectDbService(cfg),
    data = new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits),
    apps = new AppsService(pool, schema, limits)
  const exports = new ExportsService(pool, data, limits),
    credits = new CreditsService(pool, schema)
  const users: string[] = [],
    ids: string[] = []
  async function fixture(plan = 'pro'): Promise<ProjectCtx> {
    const id = 'entitlement-' + randomUUID()
    users.push(id)
    await addPerson(pool, id, { plan })
    const project = await projects.create(alone(id))
    ids.push(project.id)
    return {
      project,
      user: { id, name: id, email: id + '@test.invalid', image: null, isAdmin: false,
        workspace: { id: personalWorkspace(id), name: '', ownerName: id, personal: true, role: 'owner', plan: plan as any, members: 1 } },
    }
  }
  async function bytes(stream: NodeJS.ReadableStream) {
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks)
  }
  beforeAll(async () => {
    await schema.ready()
  }, 30000)
  afterAll(async () => {
    for (const id of ids) await projects.remove(id)
    for (const id of users) await pool.query('DELETE FROM "user" WHERE id=$1', [id])
    await pool.end()
    await db.onApplicationShutdown?.()
    await rm(cfg.env.DATA_DIR, { recursive: true, force: true })
  }, 30000)
  test('expired Pro is held to the Free project limit and cannot obtain exclusive capabilities', async () => {
    const ctx = await fixture()
    // Pro has no project limit, so an account can hold more than Free allows when it lapses.
    const held = PLANS.free.projects! + 1
    while ((await projects.listFor(ctx.user.id)).length < held) ids.push((await projects.create(alone(ctx.user.id))).id)
    await pool.query(
      `UPDATE lb_workspaces SET stripe_subscription_id='sub_expired',stripe_paid_until=$2 WHERE id=$1`,
      [ctx.user.id, new Date(Date.now() - 1000).toISOString()],
    )
    await expect(projects.create(alone(ctx.user.id))).rejects.toThrow('Project limit')
    await expect(exports.sql(ctx)).rejects.toThrow('Pro')
    expect((await limits.usage(ctx.user.id)).plan).toBe('free')
    expect((await projects.listFor(ctx.user.id)).length).toBe(held)
  })
  test('account-wide concurrent reservations cannot spend the same capacity twice', async () => {
    const ctx = await fixture('free'),
      p = await projects.create(alone(ctx.user.id))
    ids.push(p.id)
    const old = cfg.env.FREE_QUOTA_MB
    cfg.env.FREE_QUOTA_MB = 1
    try {
      const results = await Promise.allSettled(
        [ctx.project.id, p.id].map((id) =>
          limits.reserve({ workspaceId: ctx.user.workspace.id, projectId: id, category: 'attachments', key: 'test:' + id }, 700_000),
        ),
      )
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const winner = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<string>
      await limits.settle(winner.value, true)
      expect((await limits.usage(ctx.user.id)).used).toBe(700_000)
      const replacement = await limits
        .reserve(
          { workspaceId: ctx.user.workspace.id, projectId: ctx.project.id, category: 'attachments', key: 'test:' + ctx.project.id },
          100_000,
        )
        .catch(() => null)
      if (replacement) await limits.settle(replacement, false)
      expect((await limits.usage(ctx.user.id)).reserved).toBe(0)
    } finally {
      cfg.env.FREE_QUOTA_MB = old
    }
  })
  test('source byte accounting supports replacement, binary files and quota rollback', async () => {
    const ctx = await fixture('free'),
      old = cfg.env.FREE_QUOTA_MB
    cfg.env.FREE_QUOTA_MB = 1
    try {
      await apps.saveSnapshot(ctx.project.id, [{ path: 'binary.png', content: 'AP+A', encoding: 'base64' }])
      expect((await limits.usage(ctx.user.id)).categories.source).toBe(3)
      await expect(
        apps.saveSnapshot(ctx.project.id, [{ path: 'big.txt', content: 'x'.repeat(1_100_000) }]),
      ).rejects.toThrow('quota')
      expect((await apps.loadSnapshot(ctx.project.id))?.[0].path).toBe('binary.png')
      await apps.saveSnapshot(ctx.project.id, [{ path: 'a.txt', content: 'x' }])
      expect((await limits.usage(ctx.user.id)).categories.source).toBe(1)
    } finally {
      cfg.env.FREE_QUOTA_MB = old
    }
  })
  test('large files are stored in parts and read back whole', async () => {
    const ctx = await fixture()
    const model = Buffer.alloc(3_000_000, 7).toString('base64')
    const text = '墨'.repeat(600_000) + '😀'.repeat(300_000)
    const tree = [
      { path: 'public/model.glb', content: model, encoding: 'base64' as const },
      { path: 'src/big.ts', content: text },
      { path: 'src/main.ts', content: 'export {}' },
    ]
    await apps.saveSnapshot(ctx.project.id, tree)
    const parts = await pool.query('SELECT count(*) n FROM lb_app_file_parts WHERE app_id=$1', [ctx.project.id])
    expect(Number(parts.rows[0].n)).toBeGreaterThan(4)
    const stored = await pool.query('SELECT length(files) n FROM lb_app_files WHERE app_id=$1', [ctx.project.id])
    expect(Number(stored.rows[0].n)).toBeLessThan(1000)
    expect(await apps.loadSnapshot(ctx.project.id)).toEqual(tree)
    expect((await apps.versionedSnapshot(ctx.project.id)).files).toEqual(tree)
    // Saving the same tree again is a no-op; its size counts as its decoded bytes.
    const version = (await apps.versions(ctx.project.id)).sourceVersion
    await apps.saveSnapshot(ctx.project.id, tree)
    expect((await apps.versions(ctx.project.id)).sourceVersion).toBe(version)
    const size = 3_000_000 + Buffer.byteLength(text) + 9
    expect((await limits.usage(ctx.user.id)).categories.source).toBe(size)
    await pool.query('DELETE FROM lb_storage_files WHERE key=$1', ['source:' + ctx.project.id])
    expect((await limits.usage(ctx.user.id)).categories.source).toBe(size)
    // A smaller tree drops the old parts; removing the tree drops the rest.
    await apps.saveSnapshot(ctx.project.id, [{ path: 'src/main.ts', content: 'x' }])
    expect(Number((await pool.query('SELECT count(*) n FROM lb_app_file_parts WHERE app_id=$1', [ctx.project.id])).rows[0].n)).toBe(0)
    await apps.saveSnapshot(ctx.project.id, tree)
    await pool.query('DELETE FROM lb_app_files WHERE app_id=$1', [ctx.project.id])
    expect(Number((await pool.query('SELECT count(*) n FROM lb_app_file_parts WHERE app_id=$1', [ctx.project.id])).rows[0].n)).toBe(0)
  })
  test('published slots are reserved atomically and failure frees the slot', async () => {
    const ctx = await fixture('free'),
      b = await apps.create(ctx.project.id, 'second')
    const results = await Promise.allSettled([ctx.project.id, b.id].map((id) => limits.reservePublish(ctx.user.id, id)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    for (const id of [ctx.project.id, b.id]) await limits.releasePublish(id)
    await limits.reservePublish(ctx.user.id, b.id)
    await limits.releasePublish(b.id)
  })
  test('over-quota SQL writes roll back while reads and cleanup remain available', async () => {
    const ctx = await fixture('free'),
      p = ctx.project
    await data.query(p, 'CREATE TABLE items(id int)', [], 'owner')
    await data.query(p, 'INSERT INTO items VALUES(1)', [], 'app')
    const old = cfg.env.FREE_QUOTA_MB
    cfg.env.FREE_QUOTA_MB = 0
    try {
      await expect(data.query(p, 'INSERT INTO items VALUES(2)', [], 'app')).rejects.toThrow('quota')
      expect((await data.query(p, 'SELECT * FROM items', [], 'app')).rows).toHaveLength(1)
      await data.query(p, 'DELETE FROM items', [], 'app')
      expect((await data.query(p, 'SELECT * FROM items', [], 'app')).rows).toHaveLength(0)
    } finally {
      cfg.env.FREE_QUOTA_MB = old
    }
  })
  test('full SQL restores data; ZIP preserves binary files and excludes secret files', async () => {
    const ctx = await fixture()
    await data.query(ctx.project, 'CREATE TABLE sample(id int, label text)', [], 'owner')
    await data.query(ctx.project, "INSERT INTO sample VALUES(1, '你好')", [], 'app')
    const dump = await bytes(await exports.sql(ctx))
    const restored = new Database(':memory:')
    restored.exec(dump.toString())
    expect(restored.query('SELECT * FROM sample').all()).toEqual([{ id: 1, label: '你好' }])
    restored.close()
    await apps.saveSnapshot(ctx.project.id, [
      { path: 'bun.lock', content: 'lock' },
      { path: 'public/a.bin', encoding: 'base64', content: 'AP+A' },
      { path: '.env', content: 'SECRET=do-not-export' },
      { path: 'src/main.ts', content: 'export {}' },
      { path: 'public/large.bin', encoding: 'base64', content: Buffer.alloc(1_000_000, 9).toString('base64') },
    ])
    const zip = await bytes(await exports.source(ctx)),
      file = '/tmp/lovbase-export-' + randomUUID() + '.zip'
    await writeFile(file, zip)
    try {
      const result = Bun.spawnSync(['unzip', '-p', file, `apps/${ctx.project.id}/public/a.bin`])
      expect([...result.stdout]).toEqual([0, 255, 128])
      const large = Bun.spawnSync(['unzip', '-p', file, `apps/${ctx.project.id}/public/large.bin`]).stdout
      expect(large.length).toBe(1_000_000)
      expect(large.every((b: number) => b === 9)).toBe(true)
      const names = Bun.spawnSync(['unzip', '-Z1', file]).stdout.toString()
      expect(names).toContain('bun.lock')
      expect(names).not.toContain('.env')
    } finally {
      await unlink(file)
    }
  }, 30000)
  test('legacy source backfill is idempotent and old bytes count before the manifest exists', async () => {
    const ctx = await fixture()
    await pool.query('INSERT INTO lb_app_files(app_id,files) VALUES($1,$2)', [
      ctx.project.id,
      JSON.stringify([
        { path: 'old.txt', content: '你好' },
        { path: 'binary.bin', content: 'AP+A', encoding: 'base64' },
      ]),
    ])
    expect((await limits.usage(ctx.user.id)).categories.source).toBe(9)
    const reconciler = new StorageReconciler(pool, schema, cfg, { enabled: false } as any, limits)
    await reconciler.reconcile()
    await reconciler.reconcile()
    const orphanInventory = new StorageReconciler(
      pool,
      schema,
      cfg,
      {
        enabled: true,
        listObjects: async () => [{ key: 'public/avatar/deleted-account/old.png', size: 100 }],
      } as any,
      limits,
    )
    await orphanInventory.reconcile()
    expect((await limits.usage(ctx.user.id)).categories.source).toBe(9)
    await apps.saveSnapshot(ctx.project.id, [{ path: 'smaller.txt', content: 'x' }])
    expect((await limits.usage(ctx.user.id)).categories.source).toBe(1)
  })
  test('inline attachment cleanup releases capacity without object storage', async () => {
    const ctx = await fixture()
    const content = Buffer.from('inline attachment')
    const key = chatAttachmentKey(ctx.project.id, createHash('sha256').update(content).digest('hex'), 'note.txt')
    const storage = new StorageService(cfg, limits)
    await storage.inline(ctx.project.id, key, content.length)
    await pool.query('INSERT INTO lb_chat(project_id,messages) VALUES($1,$2)', [
      ctx.project.id,
      JSON.stringify([
        {
          id: 'inline-message',
          role: 'user',
          parts: [{ type: 'file', filename: 'note.txt', url: 'data:text/plain;base64,' + content.toString('base64') }],
        },
      ]),
    ])
    const reconciler = new StorageReconciler(pool, schema, cfg, { enabled: false } as any, limits)
    await reconciler.reconcile()
    await reconciler.reconcile()
    expect((await limits.usage(ctx.user.id)).categories.attachments).toBe(content.length)
    await pool.query("UPDATE lb_chat SET messages='[]' WHERE project_id=$1", [ctx.project.id])
    await reconciler.reconcile()
    expect((await limits.usage(ctx.user.id)).categories.attachments ?? 0).toBe(0)
  })
  test('a downgrade between storage reservation and commit is rechecked and can be aborted', async () => {
    const ctx = await fixture(),
      old = cfg.env.FREE_QUOTA_MB
    cfg.env.FREE_QUOTA_MB = 1
    try {
      const id = await limits.reserve(
        { workspaceId: ctx.user.workspace.id, projectId: ctx.project.id, category: 'attachments', key: 'expire:' + ctx.project.id },
        1_100_000,
      )
      await pool.query(
        `UPDATE lb_workspaces SET stripe_subscription_id='sub_expired',stripe_paid_until=$2 WHERE id=$1`,
        [ctx.user.id, new Date(Date.now() - 1000).toISOString()],
      )
      await expect(limits.settle(id, true)).rejects.toThrow('quota')
      await limits.settle(id, false)
      expect((await limits.usage(ctx.user.id)).reserved).toBe(0)
    } finally {
      cfg.env.FREE_QUOTA_MB = old
    }
  })
  test('all model entrypoints persist streamed, JSON, missing and BYOK usage without duplicate recovery charges', async () => {
    const ctx = await fixture(),
      runId = randomUUID(),
      requests: any[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json()
        requests.push(body)
        if (req.url.endsWith('/missing')) return Response.json({ choices: [] })
        if (req.url.endsWith('/fail')) return new Response('failed', { status: 503 })
        const data = {
          usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 100 } },
        }
        return body.stream
          ? new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
              headers: { 'content-type': 'text/event-stream' },
            })
          : Response.json(data)
      },
    })
    try {
      const rates = new RatesService({ get: async () => null } as any),
        meter = new ModelMeterService(pool, credits, rates, limits)
      const config = { model: 'gpt-5.6-sol', baseURL: String(server.url), apiKey: 'test', source: 'platform' as const }
      const call = meter.fetchFor(config, { userId: ctx.user.id, workspaceId: ctx.user.workspace.id, projectId: ctx.project.id, runId })
      for (const [path, stream] of [
        ['json', false],
        ['stream', true],
        ['missing', false],
        ['fail', false],
      ] as const)
        await (await call(new URL(path, server.url), { method: 'POST', body: JSON.stringify({ stream }) })).text()
      const own = meter.fetchFor(
        { ...config, source: 'user' },
        { userId: ctx.user.id, workspaceId: ctx.user.workspace.id, projectId: ctx.project.id, runId },
      )
      await (await own(new URL('json', server.url), { method: 'POST', body: '{}' })).text()
      const ledger = (
        await pool.query('SELECT * FROM lb_model_requests WHERE run_id=$1 ORDER BY created_at', [runId])
      ).rows
      expect(ledger).toHaveLength(5)
      expect(ledger.filter((r) => r.status === 'charged')).toHaveLength(3)
      expect(ledger.filter((r) => r.status === 'usage_missing')).toHaveLength(2)
      expect(ledger.find((r) => r.byok).credits).toBe(0)
      expect(JSON.parse(ledger[0].usage).cachedTokens).toBe(100)
      expect(requests[1].stream_options.include_usage).toBe(true)
      const before = (await credits.balanceOf(ctx.user.id)).used
      const recovery = new GenerationService(pool, cfg, credits, rates, {} as any, {} as any, limits, meter)
      await recovery.reconcile()
      await recovery.reconcile()
      expect((await credits.balanceOf(ctx.user.id)).used).toBe(before)
      await pool.query(
        `UPDATE lb_workspaces SET stripe_subscription_id='sub_expired',stripe_paid_until=$2 WHERE id=$1`,
        [ctx.user.id, new Date(Date.now() - 1000).toISOString()],
      )
      await expect(own(new URL('json', server.url), { method: 'POST', body: '{}' })).rejects.toThrow('BYOK')
    } finally {
      await server.stop(true)
    }
  })
  test('model and container reconciliation debit wallets once, including concurrent retries', async () => {
    const ctx = await fixture()
    await pool.query('UPDATE lb_workspaces SET credits_bonus=100 WHERE id=$1', [ctx.user.id])
    const charge = {
      kind: 'build_app' as const,
      idempotencyKey: 'test:' + randomUUID(),
      credits: 650,
      projectId: ctx.project.id,
    }
    await Promise.all([credits.charge(ctx.user.id, charge), credits.charge(ctx.user.id, charge)])
    expect((await credits.balanceOf(ctx.user.id)).bonus).toBe(50)
    const runId = randomUUID(),
      requestId = randomUUID()
    await pool.query(
      `INSERT INTO lb_generation_runs(id,user_id,project_id,app_id,model,tier,byok,status,container_ms,container_credits,container_cost)
      VALUES($1,$2,$3,$3,'test','standard',0,'finished',1000,2,0.01)`,
      [runId, ctx.user.id, ctx.project.id],
    )
    await pool.query(
      `INSERT INTO lb_model_requests(id,run_id,user_id,project_id,model,byok,usage,credits,cost_usd,status)
      VALUES($1,$2,$3,$4,'test',0,'{"inTokens":3,"outTokens":4}',3,0.01,'measured')`,
      [requestId, runId, ctx.user.id, ctx.project.id],
    )
    const meter = new GenerationService(pool, cfg, credits, {} as any, {} as any, {} as any, limits, {} as any)
    await Promise.all([meter.reconcile(), meter.reconcile()])
    await meter.reconcile()
    expect((await credits.balanceOf(ctx.user.id)).bonus).toBe(45)
  })
})
