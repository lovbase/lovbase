import { Injectable } from '../../di'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool, type PoolClient } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'

// ── Sandbox container slots ──
// A fixed number of container slots (SANDBOX_SLOT_COUNT, matching Cloudflare's max_instances),
// leased to one app at a time. A lease is busy while a job runs, warm for a grace period after so
// the next edit is fast, then released. Waiting jobs queue by priority and age. Every operation is
// one platform-database transaction (they run one at a time), which is what makes it atomic.
// Times are epoch milliseconds.

export { leaseSchema } from './lease.schema'

export type SandboxLease = { appId: string; jobId: string; slotId: number; generation: number }
export type StaleSandboxLease = SandboxLease & { state: string; leaseUntil: number }
export type ComposerLeaseActivity = { generation: number; warmUntil: number; keepalive: boolean }

type Row = { app_id: string; slot_id: number; owner_job_id: string | null; generation: number; state: string; lease_until: number; warm_until: number }

@Injectable()
export class SandboxLeaseService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly cfg: ConfigService,
  ) {}

  private get ttl() { return this.cfg.env.SANDBOX_LEASE_TTL_SECONDS * 1000 }

  private async tx<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    await this.schema.ready()
    const db = await this.pool.connect()
    try {
      await db.query('BEGIN')
      const out = await fn(db)
      await db.query('COMMIT')
      return out
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      db.release()
    }
  }

  private async lease(db: PoolClient, appId: string): Promise<Row | undefined> {
    return (await db.query<Row>('SELECT * FROM lb_sandbox_leases WHERE app_id = $1', [appId])).rows[0]
  }

  /**
   * The app's container for this job: its existing warm lease (or its own busy one), else a free
   * slot once this job is first in line. Null means wait and ask again.
   */
  async acquire(appId: string, jobId: string, createdAt: number, priority = 2): Promise<SandboxLease | null> {
    return this.tx(async (db) => {
      const now = Date.now()
      const current = await this.lease(db, appId)
      if (current) {
        if ((current.state === 'warm' || (current.state === 'busy' && current.owner_job_id === jobId)) && current.lease_until > now) {
          await db.query(`UPDATE lb_sandbox_leases SET owner_job_id = $2, state = 'busy', lease_until = $3 WHERE app_id = $1`, [appId, jobId, now + this.ttl])
          await db.query('DELETE FROM lb_sandbox_waiting WHERE job_id = $1', [jobId])
          return { appId, jobId, slotId: current.slot_id, generation: current.generation }
        }
        // One app, one container, one lease: a competing preview waits for the active job rather
        // than taking a second slot and overwriting this app's ownership.
        return null
      }
      // Priority 1 (paid) sorts ahead of everyone else; age orders within a priority.
      await db.query(`INSERT INTO lb_sandbox_waiting (job_id, score) VALUES ($1, $2) ON CONFLICT (job_id) DO UPDATE SET score = excluded.score`,
        [jobId, createdAt + (priority === 1 ? 0 : 1e15)])
      const first = (await db.query('SELECT job_id FROM lb_sandbox_waiting ORDER BY score, job_id LIMIT 1')).rows[0]?.job_id
      if (first !== jobId) return null
      const taken = new Set((await db.query('SELECT slot_id FROM lb_sandbox_leases')).rows.map((r) => Number(r.slot_id)))
      let slot = 0
      for (let i = 1; i <= this.cfg.env.SANDBOX_SLOT_COUNT; i++) if (!taken.has(i)) { slot = i; break }
      if (!slot) return null
      // Generations only grow, and never fall behind the clock (so they stay unique across resets).
      const previous = Number((await db.query(`SELECT value FROM lb_sandbox_counters WHERE name = 'generation'`)).rows[0]?.value ?? 0)
      const generation = Math.max(previous + 1, now)
      await db.query(`INSERT INTO lb_sandbox_counters (name, value) VALUES ('generation', $1) ON CONFLICT (name) DO UPDATE SET value = excluded.value`, [generation])
      await db.query(`INSERT INTO lb_sandbox_leases (app_id, slot_id, owner_job_id, generation, state, lease_until, warm_until) VALUES ($1, $2, $3, $4, 'busy', $5, 0)`,
        [appId, slot, jobId, generation, now + this.ttl])
      await db.query('DELETE FROM lb_sandbox_waiting WHERE job_id = $1', [jobId])
      return { appId, jobId, slotId: slot, generation }
    })
  }

  /** The owner's lease, still this generation and not yet expired. */
  private owned(row: Row | undefined, lease: SandboxLease): row is Row {
    return !!row && row.owner_job_id === lease.jobId && Number(row.generation) === Number(lease.generation)
  }

  async renew(lease: SandboxLease): Promise<boolean> {
    return this.tx(async (db) => {
      const now = Date.now(), row = await this.lease(db, lease.appId)
      if (!this.owned(row, lease) || row.lease_until <= now) return false
      await db.query('UPDATE lb_sandbox_leases SET lease_until = $2 WHERE app_id = $1', [lease.appId, now + this.ttl])
      return true
    })
  }

  async release(lease: SandboxLease): Promise<boolean> {
    return this.tx(async (db) => {
      if (!this.owned(await this.lease(db, lease.appId), lease)) return false
      await db.query('DELETE FROM lb_sandbox_leases WHERE app_id = $1', [lease.appId])
      await db.query('DELETE FROM lb_sandbox_waiting WHERE job_id = $1', [lease.jobId])
      return true
    })
  }

  async beginRelease(lease: SandboxLease): Promise<boolean> {
    return this.tx(async (db) => {
      if (!this.owned(await this.lease(db, lease.appId), lease)) return false
      await db.query(`UPDATE lb_sandbox_leases SET state = 'releasing', lease_until = $2 WHERE app_id = $1`, [lease.appId, Date.now() + this.ttl])
      return true
    })
  }

  async markWarm(lease: SandboxLease, warmUntil: number): Promise<boolean> {
    return this.tx(async (db) => {
      if (!this.owned(await this.lease(db, lease.appId), lease)) return false
      await db.query(`UPDATE lb_sandbox_leases SET state = 'warm', warm_until = $2, lease_until = $3 WHERE app_id = $1`,
        [lease.appId, warmUntil, warmUntil + this.ttl])
      return true
    })
  }

  /** A warm lease whose grace period is over, claimed for releasing. */
  async beginWarmRelease(appId: string, generation: number): Promise<SandboxLease | null> {
    return this.tx(async (db) => {
      const now = Date.now(), row = await this.lease(db, appId)
      if (!row || row.state !== 'warm' || Number(row.generation) !== Number(generation) || row.warm_until > now) return null
      await db.query(`UPDATE lb_sandbox_leases SET state = 'releasing', lease_until = $2 WHERE app_id = $1`, [appId, now + this.ttl])
      return { appId, generation: Number(row.generation), slotId: row.slot_id, jobId: row.owner_job_id ?? '' }
    })
  }

  /** Someone is editing in the builder: keep the warm container a while longer. */
  async composerActivity(appId: string): Promise<ComposerLeaseActivity | null> {
    return this.tx(async (db) => {
      const now = Date.now()
      await this.mark(db, `composer:${appId}`, String(now), (this.cfg.env.CONTAINER_WARM_GRACE_SECONDS + 60) * 1000, true)
      const row = await this.lease(db, appId)
      if (!row || row.state !== 'warm') return null
      const warmUntil = now + this.cfg.env.CONTAINER_WARM_GRACE_SECONDS * 1000
      await db.query('UPDATE lb_sandbox_leases SET warm_until = $2, lease_until = $3, composer_at = $4 WHERE app_id = $1',
        [appId, warmUntil, warmUntil + this.ttl, now])
      // At most one keepalive ping per app every 30 seconds.
      const keepalive = await this.mark(db, `keepalive:${appId}`, String(now), 30_000, false)
      return { generation: Number(row.generation), warmUntil, keepalive }
    })
  }

  /** Sets a marker; unless `overwrite`, only when there is no live one. True when it was set. */
  private async mark(db: PoolClient, key: string, value: string, ttlMs: number, overwrite: boolean): Promise<boolean> {
    const now = Date.now()
    await db.query('DELETE FROM lb_sandbox_marks WHERE key = $1 AND expires_at <= $2', [key, now])
    const r = await db.query(
      `INSERT INTO lb_sandbox_marks (key, value, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO ${overwrite ? 'UPDATE SET value = excluded.value, expires_at = excluded.expires_at' : 'NOTHING'}`,
      [key, value, now + ttlMs])
    return r.rowCount > 0
  }

  async removeApp(appId: string) {
    await this.tx(async (db) => {
      const row = await this.lease(db, appId)
      if (row?.owner_job_id) await db.query('DELETE FROM lb_sandbox_waiting WHERE job_id = $1', [row.owner_job_id])
      await db.query('DELETE FROM lb_sandbox_leases WHERE app_id = $1', [appId])
      await db.query('DELETE FROM lb_sandbox_marks WHERE key IN ($1, $2)', [`composer:${appId}`, `keepalive:${appId}`])
    })
  }

  async stale(): Promise<StaleSandboxLease[]> {
    await this.schema.ready()
    const rows = (await this.pool.query<Row>('SELECT * FROM lb_sandbox_leases WHERE lease_until <= $1', [Date.now()])).rows
    return rows.map((r) => ({
      appId: r.app_id, jobId: r.owner_job_id ?? '', slotId: Number(r.slot_id), generation: Number(r.generation),
      state: r.state, leaseUntil: Number(r.lease_until),
    }))
  }

  async forceRelease(lease: StaleSandboxLease): Promise<boolean> {
    return this.tx(async (db) => {
      const row = await this.lease(db, lease.appId)
      if (!row || Number(row.generation) !== Number(lease.generation)) return false
      await db.query('DELETE FROM lb_sandbox_leases WHERE app_id = $1', [lease.appId])
      return true
    })
  }

  /** An expired lease, claimed for releasing by whoever gets here first. */
  async claimStale(lease: StaleSandboxLease): Promise<boolean> {
    return this.tx(async (db) => {
      const now = Date.now(), row = await this.lease(db, lease.appId)
      if (!row || Number(row.generation) !== Number(lease.generation) || Number(row.slot_id) !== Number(lease.slotId)) return false
      if (row.lease_until > now) return false
      await db.query(`UPDATE lb_sandbox_leases SET state = 'releasing', lease_until = $2 WHERE app_id = $1`, [lease.appId, now + this.ttl])
      return true
    })
  }
}
