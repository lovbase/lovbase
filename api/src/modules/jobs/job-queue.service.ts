import { Inject, Injectable, Optional } from '../../di'
import { Logger } from '../../common/logger'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { CLOUDFLARE, type CloudflareBindings } from '../../runtime/cloudflare'
import { JobRepository } from './job.repository'

// ── Delivering jobs ──
// `lb_jobs` is the queue: a job row is the source of truth, and claiming it (an atomic status
// change) is what makes one worker its only executor. Delivery is only a nudge to go and claim:
// on Cloudflare a Workflow instance named after the job, locally a call into this process's runtime.
// Every job starts at once: nothing here waits for another job to end. Jobs
// whose nudge was lost are found again by `reconcile`, and jobs whose executor died are found by
// their heartbeat going quiet. Priority is applied where capacity is actually scarce — the sandbox
// lease queue orders waiting jobs by plan and age (sandbox-lease.service.ts).

export type ContainerReleaseData = { appId: string; generation: number; expectedSourceVersion: number }
export type ScheduledTask = { key: string; kind: 'container.release'; data: ContainerReleaseData; attempts: number }

/** A job whose heartbeat is older than this is considered dead. */
export const HEARTBEAT_TIMEOUT_MS = 90_000

type Kick = (jobId: string) => void

@Injectable()
export class JobQueueService {
  private readonly log = new Logger('job-queue')
  private kick: Kick | null = null
  private dueTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly jobs: JobRepository,
    @Optional() @Inject(CLOUDFLARE) private readonly cf?: CloudflareBindings,
  ) {}

  /** Locally, the runtime in this process takes deliveries. */
  onDeliver(kick: Kick) { this.kick = kick }

  async enqueue(jobId: string): Promise<boolean> {
    try {
      // Nudge first, then record it: if it fails the job stays unenqueued and `reconcile` asks again.
      // Asking twice is harmless: a job has one instance, and a second one is refused.
      if (this.cf?.JOB_RUNS) await this.cf.JOB_RUNS.create({ id: jobId, params: { jobId } }).catch((error) => {
        if (!/already[._ ]exists/i.test(error instanceof Error ? error.message : String(error))) throw error
      })
      else this.kick?.(jobId)
      await this.jobs.markEnqueued(jobId)
      return true
    } catch (error) {
      this.log.warn(`enqueue ${jobId} deferred: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** Re-delivers jobs nobody was told about, and settles jobs whose executor died. */
  async reconcile(): Promise<number> {
    let sent = 0
    for (const job of await this.jobs.unenqueued()) if (await this.enqueue(job.id)) sent++
    const beats = new Map((await this.pool.query('SELECT job_id, at FROM lb_job_heartbeats')).rows.map((r) => [String(r.job_id), Number(r.at)]))
    const now = Date.now()
    for (const row of await this.jobs.unsettled()) {
      const last = beats.get(row.id) ?? (row.started_at ? new Date(row.started_at).getTime() : now)
      if (now - last < HEARTBEAT_TIMEOUT_MS) continue
      // Never replay a dead job's side effects: it ends here, and the user can retry.
      await this.jobs.finish(row.id, row.cancel_requested_at ? 'cancelled' : 'interrupted',
        row.cancel_requested_at ? undefined : 'Worker stopped before recording the task result; please retry')
      await this.pool.query('DELETE FROM lb_job_heartbeats WHERE job_id = $1', [row.id])
    }
    return sent
  }

  async heartbeat(jobId: string, workerId: string) {
    await this.pool.query(
      `INSERT INTO lb_job_heartbeats (job_id, worker_id, at) VALUES ($1, $2, $3)
       ON CONFLICT (job_id) DO UPDATE SET worker_id = excluded.worker_id, at = excluded.at`, [jobId, workerId, Date.now()])
  }

  async endHeartbeat(jobId: string) {
    await this.pool.query('DELETE FROM lb_job_heartbeats WHERE job_id = $1', [jobId]).catch(() => {})
  }

  /**
   * Kept for callers that change a user's plan: waiting jobs pick their new priority up on their
   * next turn in the sandbox lease queue, which re-reads it every second, so there is nothing to
   * reorder here.
   */
  async refreshPriorities() {}

  /** A job not yet picked up is cancelled outright; a running one notices `cancel_requested_at`. */
  async cancel(jobId: string) {
    const row = await this.jobs.get(jobId)
    if (row?.status === 'queued') await this.jobs.finish(jobId, 'cancelled')
  }

  private releaseKey(appId: string, generation: number) { return `release-${appId}-${generation}` }

  /** Release a warm container once its grace period is over (or later, if extended). */
  async scheduleRelease(data: ContainerReleaseData, warmUntil: number) {
    await this.schema.ready()
    await this.pool.query(
      `INSERT INTO lb_scheduled (key, kind, data, run_at) VALUES ($1, 'container.release', $2, $3)
       ON CONFLICT (key) DO UPDATE SET data = excluded.data, run_at = excluded.run_at, attempts = 0`,
      [this.releaseKey(data.appId, data.generation), data, warmUntil])
    this.wake(warmUntil)
  }

  async cancelRelease(appId: string, generation: number) {
    await this.pool.query('DELETE FROM lb_scheduled WHERE key = $1', [this.releaseKey(appId, generation)])
  }

  /** Asks to be woken around `at`: a delayed Queue message, or a timer in this process. */
  private wake(at: number) {
    const delay = Math.max(0, at - Date.now())
    if (this.cf?.JOBS) {
      void this.cf.JOBS.send({ task: 'due' }, { delaySeconds: Math.min(43_200, Math.ceil(delay / 1000)) }).catch(() => {})
      return
    }
    // The periodic sweep is the safety net; this only makes the common case prompt.
    clearTimeout(this.dueTimer)
    this.dueTimer = setTimeout(() => this.kick?.('__due__'), Math.min(delay, 2 ** 31 - 1))
    ;(this.dueTimer as { unref?: () => void }).unref?.()
  }

  /** Takes the scheduled tasks that are due (each at most once). */
  async takeDue(limit = 20): Promise<ScheduledTask[]> {
    await this.schema.ready()
    const db = await this.pool.connect()
    try {
      await db.query('BEGIN')
      const rows = (await db.query('SELECT * FROM lb_scheduled WHERE run_at <= $1 ORDER BY run_at LIMIT $2', [Date.now(), limit])).rows
      for (const r of rows) await db.query('DELETE FROM lb_scheduled WHERE key = $1', [r.key])
      await db.query('COMMIT')
      return rows.map((r) => ({ key: String(r.key), kind: r.kind, data: JSON.parse(String(r.data)), attempts: Number(r.attempts) }))
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      db.release()
    }
  }

  /** A task that failed goes back with exponential backoff, three attempts in all. */
  async retryLater(task: ScheduledTask) {
    if (task.attempts + 1 >= 3) return false
    const at = Date.now() + 2 ** task.attempts * 2_000
    await this.pool.query(
      `INSERT INTO lb_scheduled (key, kind, data, run_at, attempts) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (key) DO NOTHING`, [task.key, task.kind, task.data, at, task.attempts + 1])
    this.wake(at)
    return true
  }
}
