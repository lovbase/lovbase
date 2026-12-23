import { inMemberWorkspace } from '../workspaces/workspaces.service'
import { LimitsService } from '../limits/limits.service'
import { generationPriority } from '@lovbase/core/entitlements'
import { Injectable, Optional } from '../../di'
import { DomainError, TooManyRequests } from '../../common/errors'
import { randomId } from '../../common/ids'
import { InjectPool, type Pool, type PoolClient } from '../../database/pool.provider'
import { bool, date, inJson, isoIn, json, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import type { JobNotice, JobRow, JobState, JobStatus, NoticeReason, TurnJobInput, TurnRecovery } from './job.types'
import { dropEmptyTurns } from '../projects/conversation.service'
import { EventsService } from '../../common/events.service'
import { PushService } from '../push/push.service'

export class ActiveProjectJob extends DomainError {
  readonly status = 409
  constructor() { super('A task for this project is already queued or running') }
}

/** A `lb_jobs` row as the code reads it: `input`/`result` parsed, times as Dates. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toJob(row: any): JobRow {
  return {
    ...row,
    input: json(row.input, {}),
    result: json(row.result),
    cancel_requested_at: date(row.cancel_requested_at),
    enqueued_at: date(row.enqueued_at),
    started_at: date(row.started_at),
    finished_at: date(row.finished_at),
    created_at: date(row.created_at)!,
    updated_at: date(row.updated_at)!,
  }
}

function noticeReason(row: { status: JobStatus; error: string | null; termination: string | null }): NoticeReason | null {
  if (row.termination === 'out_of_credits') return 'credits'
  const computer = /\bcomputer_(?:offline|lost|timeout)\b/.exec(row.error ?? '')?.[0]
  if (computer) return computer as NoticeReason
  if (/No model configured/.test(row.error ?? '')) return 'no_model'
  return row.status === 'interrupted' ? 'interrupted' : null
}

@Injectable()
export class JobRepository {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService, private readonly limits: LimitsService,
    @Optional() private readonly events?: EventsService, @Optional() private readonly push?: PushService) {}

  private notify(id: string, type: string) {
    if (!this.events) return
    void this.get(id).then((row) => {
      if (!row) return
      const payload = { jobId: row.id, projectId: row.project_id, appId: row.app_id, operation: row.input.operation, type }
      return Promise.all([
        this.events!.publish(`project:${row.project_id}`, 'snapshot', payload),
        this.events!.publish(`app:${row.app_id}`, 'snapshot', payload),
        this.events!.publish(`user:${row.user_id}`, 'notifications', payload),
      ])
    }).catch(() => {})
  }

  async createTurn(input: {
    requestId: string; projectId: string; appId: string; userId: string; turn: TurnJobInput
  }, beforeCreate?: (client: PoolClient, jobId: string) => Promise<void>): Promise<{ job: JobRow; created: boolean }> {
    await this.schema.ready()
    const existing = await this.byRequest(input.requestId)
    if (existing) {
      this.assertSameRequest(existing, input)
      return { job: existing, created: false }
    }

    const client = await this.pool.connect()
    const id = 'j' + randomId(15)
    const runId = 'r' + randomId(15)
    const priority = generationPriority((await this.planOf(input.projectId)).id,Date.now())
    const messages = dropEmptyTurns(input.turn.messages) as TurnJobInput['messages']
    const turn = { ...input.turn, messages }
    try {
      await client.query('BEGIN')
      if (beforeCreate) await beforeCreate(client, id)
      const queued = await client.query(
        `SELECT count(*) AS n FROM lb_jobs
          WHERE user_id = $1 AND status IN ('queued', 'waiting_capacity')`, [input.userId])
      if ((queued.rows[0]?.n ?? 0) >= 3) throw new TooManyRequests('You already have three queued tasks')

      if (!turn.operation) await client.query(
        `INSERT INTO lb_chat (project_id, messages) VALUES ($1, $2)
         ON CONFLICT (project_id) DO UPDATE SET messages = EXCLUDED.messages, updated_at = ${NOW}`,
        [input.projectId, JSON.stringify(messages.slice(-200))])
      await client.query(
        `INSERT INTO lb_runs (project_id, id, started_at, touched_at, finished_at, progress)
         VALUES ($1, $2, ${NOW}, ${NOW}, NULL, NULL)
         ON CONFLICT (project_id) DO UPDATE SET id = EXCLUDED.id, started_at = EXCLUDED.started_at,
           touched_at = EXCLUDED.touched_at, finished_at = NULL, progress = NULL`, [input.projectId, runId])
      const result = await client.query(
        `INSERT INTO lb_jobs
          (id, request_id, run_id, project_id, app_id, user_id, status, input, priority)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8) RETURNING *`,
        [id, input.requestId, runId, input.projectId, input.appId, input.userId, JSON.stringify(turn),priority])
      await client.query('COMMIT')
      this.notify(id, 'created')
      return { job: toJob(result.rows[0]), created: true }
    } catch (error) {
      await client.query('ROLLBACK')
      if ((error as { code?: string }).code === '23505') {
        const duplicate = await this.byRequest(input.requestId)
        if (duplicate) {
          this.assertSameRequest(duplicate, input)
          return { job: duplicate, created: false }
        }
        throw new ActiveProjectJob()
      }
      throw error
    } finally {
      client.release()
    }
  }

  private assertSameRequest(job: JobRow, input: { userId: string; projectId: string; appId: string; turn: TurnJobInput }) {
    if (job.user_id !== input.userId || job.project_id !== input.projectId || job.app_id !== input.appId)
      throw new DomainError('requestId was already used with different parameters')
  }

  async byRequest(requestId: string): Promise<JobRow | null> {
    const result = await this.pool.query(`SELECT * FROM lb_jobs WHERE request_id = $1`, [requestId])
    return result.rows[0] ? toJob(result.rows[0]) : null
  }

  async get(id: string): Promise<JobRow | null> {
    await this.schema.ready()
    const result = await this.pool.query(`SELECT * FROM lb_jobs WHERE id = $1`, [id])
    return result.rows[0] ? toJob(result.rows[0]) : null
  }

  async activeForProject(projectId: string): Promise<JobRow | null> {
    await this.schema.ready()
    const result = await this.pool.query(
      `SELECT * FROM lb_jobs WHERE project_id = $1
       AND status IN ('queued','waiting_capacity','starting','running','finalizing','cancelling')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`, [projectId])
    return result.rows[0] ? toJob(result.rows[0]) : null
  }

  async latestPublish(appId: string): Promise<JobRow | null> {
    await this.schema.ready()
    const result = await this.pool.query(
      `SELECT * FROM lb_jobs WHERE app_id = $1 AND input->>'operation' = 'publish'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`, [appId])
    return result.rows[0] ? toJob(result.rows[0]) : null
  }

  async stateForProject(projectId: string): Promise<JobState | null> {
    await this.schema.ready()
    const result = await this.pool.query(
      `SELECT j.*, CASE WHEN j.status IN ('queued','waiting_capacity') THEN (
         SELECT count(*) FROM lb_jobs ahead
          WHERE ahead.status IN ('queued','waiting_capacity') AND (ahead.priority < j.priority OR (ahead.priority=j.priority AND (ahead.created_at < j.created_at OR (ahead.created_at = j.created_at AND ahead.id < j.id))))
       ) ELSE NULL END AS queue_position
       FROM lb_jobs j WHERE j.project_id = $1
         AND (j.finished_at IS NULL OR j.finished_at > $2)
       ORDER BY j.created_at DESC, j.rowid DESC LIMIT 1`, [projectId, isoIn(-24 * 3600_000)])
    const row = result.rows[0]
    if (!row) return null
    const job = { ...toJob(row), queue_position: row.queue_position as number | null }
    return {
      id: job.id, runId: job.run_id, status: job.status,
      operation: job.input.operation,
      createdAt: new Date(job.created_at).getTime(),
      startedAt: job.started_at ? new Date(job.started_at).getTime() : null,
      cancelRequested: !!job.cancel_requested_at,
      queuePosition: job.queue_position,
      recovery: job.result?.terminationReason === 'out_of_credits' ? job.result as TurnRecovery : undefined,
    }
  }

  /** Latch the reason before an SDK can turn a thrown error into an ordinary stream part. */
  async creditExhausted(runId: string): Promise<boolean> {
    const r = await this.pool.query(`SELECT 1 FROM lb_jobs WHERE
      (run_id=$1 OR run_id=(SELECT parent_run_id FROM lb_generation_runs WHERE id=$1))
      AND result->>'terminationReason'='out_of_credits'`, [runId])
    return !!r.rowCount
  }

  async markCreditExhausted(runId: string) {
    const r = await this.pool.query(`UPDATE lb_jobs SET
      result=json_patch(coalesce(result,'{}'),'{"terminationReason":"out_of_credits"}'), updated_at=${NOW}
      WHERE (run_id=$1 OR run_id=(SELECT parent_run_id FROM lb_generation_runs WHERE id=$1))
      AND status IN ('starting','running') RETURNING id`, [runId])
    for (const row of r.rows) this.notify(row.id, 'credits_exhausted')
  }

  async updateRecovery(id: string, recovery: TurnRecovery) {
    await this.pool.query(`UPDATE lb_jobs SET result=json_patch(coalesce(result,'{}'),$2),
      updated_at=${NOW} WHERE id=$1 AND status IN ('running','finalizing','cancelling')`, [id, JSON.stringify(recovery)])
    this.notify(id, 'recovery')
  }

  async runActive(runId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM lb_jobs WHERE run_id = $1
       AND status IN ('queued','waiting_capacity','starting','running','finalizing','cancelling')`, [runId])
    return result.rowCount === 1
  }

  /** User-facing reason for a run that ended before its run recording was created. */
  async terminalErrorForRun(runId: string): Promise<string | null> {
    const result = await this.pool.query(
      `SELECT status, error FROM lb_jobs WHERE run_id = $1`, [runId])
    const job = result.rows[0] as Pick<JobRow, 'status' | 'error'> | undefined
    if (!job) return null
    if (job.status === 'failed') return job.error || 'Task failed before output started'
    if (job.status === 'interrupted') return job.error || 'Task was interrupted before output started'
    if (job.status === 'cancelled') return 'Task was cancelled'
    return null
  }

  private async planOf(projectId: string) { return this.limits.plan(await this.limits.owner(projectId)) }
  async priorityFor(id: string) {
    const row = await this.get(id)
    if (!row) return 2
    const priority = generationPriority((await this.planOf(row.project_id)).id,new Date(row.created_at).getTime())
    await this.pool.query('UPDATE lb_jobs SET priority=$2 WHERE id=$1',[id,priority])
    return priority
  }
  async waiting() {
    const r=await this.pool.query("SELECT id FROM lb_jobs WHERE status IN ('queued','waiting_capacity','starting')")
    return r.rows as {id:string}[]
  }

  async claim(id: string, workerId: string): Promise<JobRow | null> {
    const result = await this.pool.query(
      `UPDATE lb_jobs SET status = 'starting', worker_id = $2, attempt = attempt + 1,
         started_at = coalesce(started_at, ${NOW}), updated_at = ${NOW}
       WHERE id = $1 AND status IN ('queued', 'waiting_capacity') AND cancel_requested_at IS NULL
       RETURNING *`, [id, workerId])
    const row = result.rows[0] ? toJob(result.rows[0]) : null
    if (row) this.notify(row.id, 'starting')
    return row
  }

  /** A job delivered again after it was claimed (duplicate nudge, Queue retry). Never rerun its side effects. */
  async interruptRedelivery(id: string, workerId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE lb_jobs SET status = 'interrupted', error = 'Worker lock was lost',
         finished_at = ${NOW}, updated_at = ${NOW}
       WHERE id = $1 AND worker_id IS NOT $2
         AND status IN ('starting','running','finalizing') RETURNING run_id`, [id, workerId])
    const runId = result.rows[0]?.run_id
    if (runId) await this.pool.query(
      `UPDATE lb_runs SET finished_at = ${NOW}, progress = NULL WHERE id = $1`, [runId])
    if (result.rowCount === 1) this.notify(id, 'interrupted')
    return result.rowCount === 1
  }

  async markRunning(id: string, workerId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE lb_jobs SET status = 'running', updated_at = ${NOW}
       WHERE id = $1 AND worker_id = $2 AND status IN ('starting','waiting_capacity') AND cancel_requested_at IS NULL`,
      [id, workerId])
    if (result.rowCount === 1) this.notify(id, 'running')
    return result.rowCount === 1
  }

  async markWaitingCapacity(id: string, workerId: string) {
    const result = await this.pool.query(
      `UPDATE lb_jobs SET status = 'waiting_capacity', updated_at = ${NOW}
       WHERE id = $1 AND worker_id = $2 AND status IN ('starting','waiting_capacity')
         AND cancel_requested_at IS NULL`, [id, workerId])
    if (result.rowCount === 1) this.notify(id, 'waiting_capacity')
  }

  async markFinalizing(id: string, workerId: string) {
    const result = await this.pool.query(
      `UPDATE lb_jobs SET status = 'finalizing', updated_at = ${NOW}
       WHERE id = $1 AND worker_id = $2 AND status = 'running'`, [id, workerId])
    if (result.rowCount === 1) this.notify(id, 'finalizing')
  }

  async finish(id: string, status: 'succeeded' | 'cancelled' | 'failed' | 'interrupted', error?: string, result?: Record<string, unknown>) {
    const updated = await this.pool.query(
      `UPDATE lb_jobs SET status = $2, error = $3,
         result = json_patch(json_patch(coalesce(result, '{}'), coalesce($4, '{}')), CASE
           WHEN $2 IN ('failed','interrupted') THEN '{"notification":"failed"}'
           WHEN $2 = 'succeeded' AND (json_extract($4, '$.appGenerated') = 1 OR input->>'operation' IN ('build','publish'))
             THEN '{"notification":"completed"}' ELSE '{}' END),
         finished_at = ${NOW}, updated_at = ${NOW}
       WHERE id = $1 AND status NOT IN ('succeeded','cancelled','failed','interrupted')`,
      [id, status, error?.slice(0, 4000) ?? null, result ? JSON.stringify(result) : null])
    await this.pool.query(
      `UPDATE lb_runs SET finished_at = coalesce(finished_at, ${NOW}), progress = NULL
       WHERE id = (SELECT run_id FROM lb_jobs WHERE id = $1)`, [id])
    if (updated.rowCount === 1) {
      this.notify(id, status)
      if (status === 'succeeded' && this.push) void this.get(id).then((row) => {
        if (!row || !(result?.appGenerated === true || ['build', 'publish'].includes(String(row.input.operation ?? '')))) return
        return this.push!.notify(row.user_id, {
          title: 'Lovbase task completed', body: 'Your application is ready.',
          url: `/projects/${encodeURIComponent(row.project_id)}?app=${encodeURIComponent(row.app_id)}`, tag: row.id,
        })
      }).catch(() => {})
    }
  }

  /** Only terminal results created by the notification-aware worker enter this feed. */
  async notifications(userId: string): Promise<JobNotice[]> {
    await this.schema.ready()
    const result = await this.pool.query(`SELECT j.id,j.project_id AS "projectId",j.app_id AS "appId",
      a.name AS "appName",p.name AS "projectName",j.result->>'notification' AS kind,
      j.finished_at AS "finishedAt",j.input->>'operation' AS operation,j.status,j.error,
      j.result->>'terminationReason' AS termination
      FROM lb_jobs j JOIN lb_apps a ON a.id=j.app_id JOIN lb_projects p ON p.id=j.project_id
      WHERE j.user_id=$1 AND ${inMemberWorkspace('p', '$1')} AND j.notification_read_at IS NULL
        AND j.result->>'notification' IN ('completed','failed')
      ORDER BY j.finished_at DESC,j.id DESC LIMIT 20`, [userId])
    return result.rows.map(({ status, error, termination, ...row }) => ({
      ...row, reason: row.kind === 'failed' ? noticeReason({ status, error, termination }) : null,
    })) as JobNotice[]
  }

  async readNotifications(userId: string, ids: string[]) {
    await this.schema.ready()
    const result = await this.pool.query(`UPDATE lb_jobs SET notification_read_at=${NOW} WHERE user_id=$1 AND id IN ${inJson(2)} RETURNING id`, [userId, ids])
    for (const row of result.rows as { id: string }[]) this.notify(row.id, 'read')
  }

  async readAllNotifications(userId: string) {
    await this.schema.ready()
    const result = await this.pool.query(`UPDATE lb_jobs SET notification_read_at=${NOW}
      WHERE user_id=$1 AND project_id IN (SELECT p.id FROM lb_projects p WHERE ${inMemberWorkspace('p', '$1')})
        AND notification_read_at IS NULL AND result->>'notification' IN ('completed','failed')
      RETURNING id`, [userId])
    const ids = (result.rows as { id: string }[]).map(row => row.id)
    for (const id of ids) this.notify(id, 'read')
    return ids
  }

  async requestCancel(projectId: string, jobId?: string): Promise<JobRow | null> {
    const active = await this.activeForProject(projectId)
    if (active?.input.operation && (!jobId || active.id === jobId) && ['running','finalizing'].includes(active.status))
      throw new DomainError('This application operation is already executing and cannot be cancelled')
    const result = await this.pool.query(
      `UPDATE lb_jobs SET cancel_requested_at = coalesce(cancel_requested_at, ${NOW}),
         status = CASE WHEN status IN ('queued','waiting_capacity') THEN 'cancelled' ELSE 'cancelling' END,
         finished_at = CASE WHEN status IN ('queued','waiting_capacity') THEN ${NOW} ELSE finished_at END,
         updated_at = ${NOW}
       WHERE id = (SELECT id FROM lb_jobs WHERE project_id = $1 AND ($2 IS NULL OR id=$2)
         AND status IN ('queued','waiting_capacity','starting','running','finalizing')
         ORDER BY created_at DESC, rowid DESC LIMIT 1)
       AND (input->>'operation' IS NULL OR status IN ('queued','waiting_capacity','starting'))
       RETURNING *`, [projectId, jobId ?? null])
    const job = result.rows[0] ? toJob(result.rows[0]) : null
    if (!job && active?.input.operation && (!jobId || active.id === jobId))
      throw new DomainError('This application operation is already executing and cannot be cancelled')
    if (job?.status === 'cancelled') {
      await this.pool.query(`UPDATE lb_runs SET finished_at = ${NOW}, progress = NULL WHERE id = $1`, [job.run_id])
    }
    if (job) this.notify(job.id, job.status)
    return job
  }

  async cancelRequested(id: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT cancel_requested_at IS NOT NULL OR status IN ('cancelling','cancelled') AS cancel
       FROM lb_jobs WHERE id = $1`, [id])
    return result.rows[0] ? bool(result.rows[0].cancel) : true
  }

  async unenqueued(limit = 100): Promise<JobRow[]> {
    await this.schema.ready()
    const result = await this.pool.query(
      `SELECT * FROM lb_jobs WHERE status = 'queued' AND enqueued_at IS NULL
       ORDER BY created_at ASC, rowid ASC LIMIT $1`, [limit])
    return result.rows.map(toJob)
  }

  async unsettled(): Promise<JobRow[]> {
    await this.schema.ready()
    const result = await this.pool.query(
      `SELECT * FROM lb_jobs WHERE started_at IS NOT NULL
       AND status IN ('waiting_capacity','starting','running','finalizing','cancelling')`)
    return result.rows.map(toJob)
  }

  async markEnqueued(id: string) {
    await this.pool.query(
      `UPDATE lb_jobs SET enqueued_at = coalesce(enqueued_at, ${NOW}), updated_at = ${NOW}
       WHERE id = $1 AND status = 'queued'`, [id])
  }
}
