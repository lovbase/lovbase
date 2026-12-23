import type { WorkspaceId } from '../workspaces/workspace.types'
import { Injectable, Optional } from '../../di'
import { randomUUID } from 'node:crypto'
import { effectivePlan, STORAGE_MONTH_DAYS, storageOverageCredits } from '@lovbase/core/billing'
import { OVERAGE_APP_RESERVE, planOf } from '@lovbase/core/plans'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool, type PoolClient, type Queryable } from '../../database/pool.provider'
import { bool, json, NOW, nowPlus } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { CreditsService } from '../credits/credits.service'
import { QuotaExceeded, PlanLimit, NotFound, Forbidden, DomainError } from '../../common/errors'

type Db = Queryable

const MAINTENANCE = 'Maintenance: account writes are paused until storage inventory is verified'

/**
 * Bytes of one `lb_app_files.files` element (`f`, from json_each): base64 content counts as its
 * decoded size, text as its UTF-8 size. A file stored in parts carries its size (source-store.ts).
 */
export const SOURCE_FILE_BYTES = `CASE WHEN f.value->>'parts' IS NOT NULL THEN CAST(f.value->>'bytes' AS INTEGER)
  WHEN f.value->>'encoding'='base64'
  THEN length(f.value->>'content')*3/4 - (CASE WHEN f.value->>'content' LIKE '%==' THEN 2 WHEN f.value->>'content' LIKE '%=' THEN 1 ELSE 0 END)
  ELSE length(CAST(f.value->>'content' AS BLOB)) END`
export type StorageScope = { workspaceId: WorkspaceId; projectId?: string; category: string; key: string }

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
  allowRequest(key: string, cost = 1): boolean {
    const now = Date.now(),
      rate = this.ratePerMin
    const b = this.buckets.get(key) ?? { tokens: rate, at: now }
    b.tokens = Math.min(rate, b.tokens + ((now - b.at) / 60000) * rate)
    b.at = now
    this.buckets.set(key, b)
    if (b.tokens < cost) return false
    b.tokens -= cost
    return true
  }
  async plan(workspaceId: WorkspaceId, db: Db = this.pool) {
    const r = await db.query('SELECT * FROM lb_workspaces WHERE id=$1', [workspaceId])
    if (!r.rows[0]) throw new NotFound('Workspace not found')
    return planOf(effectivePlan(r.rows[0]))
  }
  /** Whether the workspace may have one more project and store anything. Inside the transaction that would create it. */
  async assertNewProject(workspaceId: WorkspaceId, db: Db) {
    const account = await this.account(workspaceId, db)
    // The free plan is one per person. Another workspace is somewhere to work once it has a plan.
    if (account.usage.plan === 'free' && !account.personal) throw new PlanLimit('This workspace needs the Pro plan')
    const { projects, projectLimit } = account.usage
    if (projectLimit !== null && projects >= projectLimit) throw new PlanLimit('Project limit reached')
    await this.assertRoom(workspaceId, account, db)
  }
  /** The workspace that owns a project and pays for it. */
  async owner(projectId: string, db: Db = this.pool): Promise<WorkspaceId> {
    const r = await db.query('SELECT workspace_id FROM lb_projects WHERE id=$1', [projectId])
    if (!r.rows[0]?.workspace_id) throw new NotFound('Project not found')
    return r.rows[0].workspace_id
  }
  async transaction<T>(_workspaceId: WorkspaceId, fn: (db: PoolClient) => Promise<T>, inventory = false): Promise<T> {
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
  async usage(workspaceId: WorkspaceId, db: Db = this.pool) {
    return (await this.account(workspaceId, db)).usage
  }
  /**
   * What every check here is decided on, in one statement: each statement is a round trip to the
   * database, and these checks run while a transaction holds it.
   */
  private async account(workspaceId: WorkspaceId, db: Db) {
    const r = await db.query(
      `SELECT w.plan, w.personal_of, w.stripe_subscription_id, w.stripe_paid_start, w.stripe_paid_until,
        -- Project databases report their own size after each write (category \`database\`).
        (SELECT json_group_object(category, bytes) FROM (
          SELECT category, sum(bytes) bytes FROM lb_storage_files WHERE workspace_id=w.id GROUP BY category)) categories,
        -- Old snapshots count immediately, before the incremental manifest backfill reaches them.
        (SELECT coalesce(sum(${SOURCE_FILE_BYTES}),0)
          FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id
          JOIN lb_app_files s ON s.app_id=a.id CROSS JOIN json_each(s.files) f
          WHERE p.workspace_id=w.id AND NOT EXISTS(SELECT 1 FROM lb_storage_files m WHERE m.key='source:'||a.id)) legacy,
        (SELECT coalesce(sum(max(delta,0)),0) FROM lb_storage_reservations WHERE workspace_id=w.id AND expires_at>${NOW}) reserved,
        (SELECT count(*) FROM lb_projects WHERE workspace_id=w.id) projects,
        (SELECT storage_ready AND NOT paused FROM lb_billing_control WHERE id=1) writable
      FROM lb_workspaces w WHERE w.id=$1`,
      [workspaceId],
    )
    const row = r.rows[0]
    if (!row) throw new NotFound('Workspace not found')
    const plan = planOf(effectivePlan(row))
    const categories: Record<string, number> = { database: 0, ...json<Record<string, number>>(row.categories, {}) }
    categories.source = (categories.source ?? 0) + Number(row.legacy)
    return {
      personal: row.personal_of !== null,
      writable: bool(row.writable),
      usage: {
        plan: plan.id,
        projects: Number(row.projects),
        projectLimit: plan.projects,
        used: Object.values(categories).reduce((a, b) => a + b, 0),
        reserved: Number(row.reserved),
        limit: (this.cfg.quotaMb[plan.id] ?? plan.storageMb) * 1024 * 1024,
        categories,
      },
    }
  }
  async assertAccount(workspaceId: WorkspaceId, db: Db = this.pool, extra = 0) {
    await this.assertRoom(workspaceId, await this.account(workspaceId, db), db, extra)
  }
  private async assertRoom(workspaceId: WorkspaceId, account: Awaited<ReturnType<LimitsService['account']>>, db: Db, extra = 0) {
    if (this.cfg.isProduction && !account.writable) throw new DomainError(MAINTENANCE)
    const u = account.usage
    if (u.projectLimit !== null && u.projects > u.projectLimit)
      throw new PlanLimit('Project limit exceeded. Delete projects or upgrade before making further changes.')
    if (u.used + u.reserved + extra <= u.limit) return
    if (u.plan === 'free') throw new QuotaExceeded('Account storage quota reached. Delete data or upgrade.')
    // A paid plan keeps going past what it includes: the excess is metered daily (StorageUsageService)
    // and paid like any other usage. Only new data stops when nothing is left to pay with; nothing
    // stored is ever removed. It also stops where a month of it would cost more than the account can
    // pay in a month, because stored data goes on costing money after the limit is reached.
    const b = await this.credits?.balanceOf(workspaceId, db)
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
      throw new DomainError(MAINTENANCE)
  }
  async assertWithinQuota(projectId: string, _plan?: string) {
    await this.assertAccount(await this.owner(projectId))
  }
  /** Called inside the same transaction as every tenant database mutation. */
  async beforeWrite(db: Db, projectId: string, cleanup = false) {
    const project = await db.query('SELECT read_only FROM lb_projects WHERE id=$1', [projectId])
    if (bool(project.rows[0]?.read_only)) throw new Forbidden('read_only')
    const workspaceId = await this.owner(projectId, db)
    if (!cleanup) await this.assertAccount(workspaceId, db)
    return workspaceId
  }
  async reserve(scope: StorageScope, bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid storage size')
    const id = randomUUID()
    await this.transaction(scope.workspaceId, async (db) => {
      await db.query(`DELETE FROM lb_storage_reservations WHERE expires_at<=${NOW}`)
      const old = await db.query('SELECT bytes FROM lb_storage_files WHERE key=$1', [scope.key])
      const delta = bytes - Number(old.rows[0]?.bytes ?? 0)
      if (delta > 0) await this.assertAccount(scope.workspaceId, db, delta)
      await db.query(
        `INSERT INTO lb_storage_reservations(id,key,workspace_id,project_id,category,bytes,delta,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,${nowPlus('+1 hour')})`,
        [id, scope.key, scope.workspaceId, scope.projectId ?? null, scope.category, bytes, delta],
      )
    })
    return id
  }
  async settle(id: string, success: boolean) {
    const found = await this.pool.query('SELECT workspace_id FROM lb_storage_reservations WHERE id=$1', [id])
    if (!found.rows[0]) return
    await this.transaction(found.rows[0].workspace_id, async (db) => {
      const r = await db.query('DELETE FROM lb_storage_reservations WHERE id=$1 RETURNING *', [id])
      const row = r.rows[0]
      if (!row || !success) return
      await db.query(
        `INSERT INTO lb_storage_files(key,workspace_id,project_id,category,bytes) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes, updated_at=${NOW}`,
        [row.key, row.workspace_id, row.project_id, row.category, row.bytes],
      )
      if (Number(row.delta) > 0) await this.assertAccount(row.workspace_id, db)
    })
  }
  async forget(key: string) {
    await this.pool.query('DELETE FROM lb_storage_files WHERE key=$1', [key])
  }
  async reservePublish(workspaceId: WorkspaceId, appId: string) {
    await this.transaction(workspaceId, async (db) => {
      const p = await this.plan(workspaceId, db)
      await this.assertAccount(workspaceId, db)
      await db.query(`DELETE FROM lb_publish_reservations WHERE expires_at<=${NOW}`)
      const r = await db.query(
        `SELECT count(*) n FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id
        WHERE p.workspace_id=$1 AND a.published_at IS NOT NULL`,
        [workspaceId],
      )
      const n = await db.query(
        'SELECT count(*) n FROM lb_publish_reservations WHERE workspace_id=$1 AND app_id<>$2',
        [workspaceId, appId],
      )
      const app = await db.query('SELECT published_at FROM lb_apps WHERE id=$1', [appId])
      if (p.publishedApps !== null && (r.rows[0].n > p.publishedApps || (!app.rows[0]?.published_at && r.rows[0].n + n.rows[0].n >= p.publishedApps)))
        throw new PlanLimit('Published app limit reached')
      await db.query(
        `INSERT INTO lb_publish_reservations(app_id,workspace_id,expires_at) VALUES($1,$2,${nowPlus('+1 hour')})
        ON CONFLICT(app_id) DO UPDATE SET expires_at=excluded.expires_at`,
        [appId, workspaceId],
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
      'SELECT p.workspace_id,a.project_id FROM lb_apps a JOIN lb_projects p ON p.id=a.project_id WHERE a.id=$1',
      [d.appId],
    )
    if (!r.rows[0]) throw new NotFound('App not found')
    const scope = {
      workspaceId: r.rows[0].workspace_id,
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
