import { Injectable, Optional } from '../../di'
import { randomUUID } from 'node:crypto'
import { effectivePlan, STORAGE_MONTH_DAYS, storageOverageCredits } from '@lovbase/core/billing'
import { OVERAGE_APP_RESERVE, planOf } from '@lovbase/core/plans'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool, type PoolClient, type Queryable } from '../../database/pool.provider'
import { bool, NOW, nowPlus } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { CreditsService } from '../credits/credits.service'
import { QuotaExceeded, PlanLimit, NotFound, Forbidden, DomainError } from '../../common/errors'

type Db = Queryable

/**
 * Bytes of one `lb_app_files.files` element (`f`, from json_each): base64 content counts as its
 * decoded size, text as its UTF-8 size. A file stored in parts carries its size (source-store.ts).
 */
export const SOURCE_FILE_BYTES = `CASE WHEN f.value->>'parts' IS NOT NULL THEN CAST(f.value->>'bytes' AS INTEGER)
  WHEN f.value->>'encoding'='base64'
  THEN length(f.value->>'content')*3/4 - (CASE WHEN f.value->>'content' LIKE '%==' THEN 2 WHEN f.value->>'content' LIKE '%=' THEN 1 ELSE 0 END)
  ELSE length(CAST(f.value->>'content' AS BLOB)) END`
export type StorageScope = { userId: string; projectId?: string; category: string; key: string }

/** Account-wide entitlements. No caller-supplied plan is trusted. */
@Injectable()
export class LimitsService {
  private readonly buckets = new Map<string, { tokens: number; at: number }>()
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly cfg: ConfigService,
    private readonly schema: SchemaService,
    @Optional() private readonly credits?: CreditsService,
  ) {}
  get ratePerMin() {
    return this.cfg.env.WS_RATE_PER_MIN
  }
  allowRequest(workspaceId: string, cost = 1): boolean {
    const now = Date.now(),
      rate = this.ratePerMin
    const b = this.buckets.get(workspaceId) ?? { tokens: rate, at: now }
    b.tokens = Math.min(rate, b.tokens + ((now - b.at) / 60000) * rate)
    b.at = now
    this.buckets.set(workspaceId, b)
    if (b.tokens < cost) return false
    b.tokens -= cost
    return true
  }
  async plan(userId: string, db: Db = this.pool) {
    const r = await db.query('SELECT * FROM "user" WHERE id=$1', [userId])
    if (!r.rows[0]) throw new NotFound('Account not found')
    return planOf(effectivePlan(r.rows[0]))
  }
  async owner(projectId: string, db: Db = this.pool): Promise<string> {
    const r = await db.query('SELECT owner_id FROM lb_projects WHERE id=$1', [projectId])
    if (!r.rows[0]?.owner_id) throw new NotFound('Project not found')
    return r.rows[0].owner_id
  }
  /**
   * Was a per-account advisory lock. The platform database runs one transaction at a time, so a
   * caller inside a transaction already has the account to itself; kept so call sites stay put.
   */
  async lock(_db: Db, _userId: string) {}
  async transaction<T>(_userId: string, fn: (db: PoolClient) => Promise<T>, inventory = false): Promise<T> {
    await this.schema.ready()
    const db = await this.pool.connect()
    try {
      await db.query('BEGIN')
      if (!inventory) await this.assertStorageReady(db)
      const result = await fn(db)
      await db.query('COMMIT')
      return result
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      db.release()
    }
  }
  async usage(userId: string, db: Db = this.pool) {
    const plan = await this.plan(userId, db)
    // Project databases report their own size after each write (category `database`).
    const f = await db.query(
      'SELECT category, sum(bytes) bytes FROM lb_storage_files WHERE user_id=$1 GROUP BY category',
      [userId],
    )
    const categories: Record<string, number> = { database: 0 }
    for (const row of f.rows) categories[row.category] = Number(row.bytes)
    // Old snapshots count immediately, before the incremental manifest backfill reaches them.
    const legacy = await db.query(
      `SELECT coalesce(sum(${SOURCE_FILE_BYTES}),0) bytes
      FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id
      JOIN lb_app_files s ON s.app_id=a.id CROSS JOIN json_each(s.files) f
      WHERE p.owner_id=$1 AND NOT EXISTS(SELECT 1 FROM lb_storage_files m WHERE m.key='source:'||a.id)`,
      [userId],
    )
    categories.source = (categories.source ?? 0) + Number(legacy.rows[0].bytes)
    const imports = await db.query(
      'SELECT coalesce(sum(length(CAST(snapshot AS BLOB))),0) bytes FROM lb_sheet_imports WHERE user_id=$1',
      [userId],
    )
    categories.imports = Number(imports.rows[0].bytes)
    const pending = await db.query(
      `SELECT coalesce(sum(max(delta,0)),0) bytes FROM lb_storage_reservations WHERE user_id=$1 AND expires_at>${NOW}`,
      [userId],
    )
    const count = await db.query('SELECT count(*) n FROM lb_projects WHERE owner_id=$1', [userId])
    const used = Object.values(categories).reduce((a, b) => a + b, 0)
    const limit = (this.cfg.quotaMb[plan.id] ?? plan.storageMb) * 1024 * 1024
    return {
      plan: plan.id,
      projects: count.rows[0].n,
      projectLimit: plan.projects,
      used,
      reserved: Number(pending.rows[0].bytes),
      limit,
      categories,
    }
  }
  async assertAccount(userId: string, db: Db = this.pool, extra = 0) {
    await this.assertStorageReady(db)
    const u = await this.usage(userId, db)
    if (u.projectLimit !== null && u.projects > u.projectLimit)
      throw new PlanLimit('Project limit exceeded. Delete projects or upgrade before making further changes.')
    if (u.used + u.reserved + extra <= u.limit) return
    if (u.plan === 'free') throw new QuotaExceeded('Account storage quota reached. Delete data or upgrade.')
    // A paid plan keeps going past what it includes: the excess is metered daily (StorageUsageService)
    // and paid like any other usage. Only new data stops when nothing is left to pay with; nothing
    // stored is ever removed. It also stops where a month of it would cost more than the account can
    // pay in a month, because stored data goes on costing money after the limit is reached.
    const b = await this.credits?.balanceOf(userId, db)
    if (b && (b.left > 0 || b.overage.appsLeft > 0)) {
      const monthly = b.included + b.bonus + (b.overage.appsLeft > 0 ? b.overage.limit + OVERAGE_APP_RESERVE : 0)
      const overMb = (u.used + u.reserved + extra - u.limit) / 1024 / 1024
      if (storageOverageCredits(overMb * STORAGE_MONTH_DAYS) <= monthly) return
    }
    throw new QuotaExceeded('Account storage quota reached. Delete data, or raise your spending limit in Settings.')
  }
  private async assertStorageReady(db: Db) {
    if (!this.cfg.isProduction) return
    const control = await db.query('SELECT paused,storage_ready FROM lb_billing_control WHERE id=1')
    if (bool(control.rows[0]?.paused) || !bool(control.rows[0]?.storage_ready))
      throw new DomainError('Maintenance: account writes are paused until storage inventory is verified')
  }
  async assertWithinQuota(projectId: string, _plan?: string) {
    await this.assertAccount(await this.owner(projectId))
  }
  /** Called inside the same transaction as every tenant database mutation. */
  async beforeWrite(db: Db, projectId: string, cleanup = false) {
    const project = await db.query('SELECT read_only FROM lb_projects WHERE id=$1', [projectId])
    if (bool(project.rows[0]?.read_only)) throw new Forbidden('read_only')
    const userId = await this.owner(projectId, db)
    await this.lock(db, userId)
    if (!cleanup) await this.assertAccount(userId, db)
    return userId
  }
  async reserve(scope: StorageScope, bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid storage size')
    const id = randomUUID()
    await this.transaction(scope.userId, async (db) => {
      await db.query(`DELETE FROM lb_storage_reservations WHERE expires_at<=${NOW}`)
      const old = await db.query('SELECT bytes FROM lb_storage_files WHERE key=$1', [scope.key])
      const delta = bytes - Number(old.rows[0]?.bytes ?? 0)
      if (delta > 0) await this.assertAccount(scope.userId, db, delta)
      await db.query(
        `INSERT INTO lb_storage_reservations(id,key,user_id,project_id,category,bytes,delta,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,${nowPlus('+1 hour')})`,
        [id, scope.key, scope.userId, scope.projectId ?? null, scope.category, bytes, delta],
      )
    })
    return id
  }
  async settle(id: string, success: boolean) {
    const found = await this.pool.query('SELECT user_id FROM lb_storage_reservations WHERE id=$1', [id])
    if (!found.rows[0]) return
    await this.transaction(found.rows[0].user_id, async (db) => {
      const r = await db.query('DELETE FROM lb_storage_reservations WHERE id=$1 RETURNING *', [id])
      const row = r.rows[0]
      if (!row || !success) return
      await db.query(
        `INSERT INTO lb_storage_files(key,user_id,project_id,category,bytes) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes, updated_at=${NOW}`,
        [row.key, row.user_id, row.project_id, row.category, row.bytes],
      )
      if (Number(row.delta) > 0) await this.assertAccount(row.user_id, db)
    })
  }
  async forget(key: string) {
    await this.pool.query('DELETE FROM lb_storage_files WHERE key=$1', [key])
  }
  async reservePublish(userId: string, appId: string) {
    await this.transaction(userId, async (db) => {
      const p = await this.plan(userId, db)
      await this.assertAccount(userId, db)
      await db.query(`DELETE FROM lb_publish_reservations WHERE expires_at<=${NOW}`)
      const r = await db.query(
        `SELECT count(*) n FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id
        WHERE p.owner_id=$1 AND a.published_at IS NOT NULL`,
        [userId],
      )
      const n = await db.query(
        'SELECT count(*) n FROM lb_publish_reservations WHERE user_id=$1 AND app_id<>$2',
        [userId, appId],
      )
      const app = await db.query('SELECT published_at FROM lb_apps WHERE id=$1', [appId])
      if (p.publishedApps !== null && (r.rows[0].n > p.publishedApps || (!app.rows[0]?.published_at && r.rows[0].n + n.rows[0].n >= p.publishedApps)))
        throw new PlanLimit('Published app limit reached')
      await db.query(
        `INSERT INTO lb_publish_reservations(app_id,user_id,expires_at) VALUES($1,$2,${nowPlus('+1 hour')})
        ON CONFLICT(app_id) DO UPDATE SET expires_at=excluded.expires_at`,
        [appId, userId],
      )
    })
  }
  async sandboxQuota(d: {
    appId: string
    category: 'build' | 'published'
    phase: 'reserve' | 'commit' | 'abort'
    bytes?: number
    reservation?: string
  }) {
    const r = await this.pool.query(
      'SELECT p.owner_id,a.project_id FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id WHERE a.id=$1',
      [d.appId],
    )
    if (!r.rows[0]) throw new NotFound('App not found')
    const scope = {
      userId: r.rows[0].owner_id,
      projectId: r.rows[0].project_id,
      category: d.category,
      key: `static:${d.appId}:${d.category}`,
    }
    if (d.phase === 'reserve') return { reservation: await this.reserve(scope, d.bytes ?? 0) }
    const found = await this.pool.query('SELECT id FROM lb_storage_reservations WHERE id=$1 AND key=$2', [
      d.reservation,
      scope.key,
    ])
    if (found.rowCount) await this.settle(d.reservation!, d.phase === 'commit')
    return { ok: true }
  }
  async releasePublish(appId: string) {
    await this.pool.query('DELETE FROM lb_publish_reservations WHERE app_id=$1', [appId])
  }
}
