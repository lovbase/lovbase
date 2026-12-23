import 'reflect-metadata'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { SchemaService } from '../src/database/schema.service'
import { JobRepository } from '../src/modules/jobs/job.repository'
import { JobQueueService } from '../src/modules/jobs/job-queue.service'
import { WorkerRuntimeService } from '../src/modules/jobs/worker-runtime.service'
import { TurnService } from '../src/modules/agent/turn.service'

const pool = localPool(':memory:')
const schema = new SchemaService(pool)
const jobs = new JobRepository(pool, schema, {} as any)
const query = (sql: string, params?: unknown[]) => pool.query(sql, params)
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

/** A user, a project and its app with the same id, so a job row can point at all three. */
async function project(id: string) {
  await query(`INSERT INTO "user"(id,name,email) VALUES($1,$1,$1||'@test.invalid') ON CONFLICT DO NOTHING`, ['u'])
  await query(`INSERT INTO lb_projects(id,workspace_id,ir) VALUES($1,'u','{"version":1,"entities":[]}')`, [id])
  await query(`INSERT INTO lb_apps(id,project_id) VALUES($1,$1)`, [id])
}
async function job(id: string, fields: Record<string, unknown>) {
  const row = { id, request_id: id, run_id: id, project_id: id, app_id: id, user_id: 'u', input: '{}', ...fields }
  const cols = Object.keys(row)
  await query(`INSERT INTO lb_jobs(${cols.join(',')}) VALUES(${cols.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row))
  await query('INSERT INTO lb_runs(project_id,id) VALUES($1,$2) ON CONFLICT DO NOTHING', [row.project_id, row.run_id])
}

beforeAll(() => schema.ready(), 30000)
afterAll(() => pool.end())

test('reconcile settles jobs whose executor went quiet without touching live ones, and frees the project', async () => {
  const queue = new JobQueueService(pool, schema, jobs)
  await project('dead')
  await job('dead', { status: 'running', worker_id: 'w:1', started_at: ago(10 * 60_000) })
  await project('alive')
  await job('alive', { status: 'running', worker_id: 'w:1', started_at: ago(10 * 60_000) })
  await query('INSERT INTO lb_job_heartbeats(job_id,worker_id,at) VALUES($1,$2,$3)', ['alive', 'w:1', Date.now()])
  await project('cancel')
  await job('cancel', { status: 'cancelling', input: '{"operation":"publish"}', started_at: ago(10 * 60_000), cancel_requested_at: ago(60_000) })
  await queue.reconcile()
  expect((await jobs.get('dead'))?.status).toBe('interrupted')
  expect((await jobs.get('alive'))?.status).toBe('running')
  expect((await jobs.get('cancel'))?.status).toBe('cancelled')
  expect((await query("SELECT finished_at FROM lb_runs WHERE id='dead'")).rows[0].finished_at).toBeTruthy()
  expect((await jobs.get('dead'))?.result).toMatchObject({ notification: 'failed' })
  expect((await jobs.get('dead'))?.finished_at).toBeInstanceOf(Date)
  // The unique project guard now permits a new publish, while the old job is never replayed.
  await job('publish', { project_id: 'dead', app_id: 'dead', status: 'queued', input: '{"operation":"publish"}' })
  await queue.reconcile()
  expect((await jobs.get('publish'))?.status).toBe('queued')
  expect((await jobs.get('publish'))?.input).toEqual({ operation: 'publish' })
})

test('on Cloudflare a job is started once, however often it is asked for, and again only if that failed', async () => {
  const started: string[] = []
  let fault = ''
  const runs = { create: async ({ id, params }: { id: string; params: { jobId: string } }) => {
    if (fault) throw new Error(fault)
    if (started.includes(id)) throw new Error('(instance.already_exists) Instance already exists')
    expect(params).toEqual({ jobId: id })
    started.push(id)
  } }
  const queue = new JobQueueService(pool, schema, jobs, { JOB_RUNS: runs } as any)
  await project('wf')
  await job('wf', { status: 'queued' })
  fault = 'Too many requests'
  expect(await queue.enqueue('wf')).toBe(false)
  expect((await jobs.unenqueued()).map((j) => j.id)).toContain('wf')
  fault = ''
  await queue.reconcile()
  expect(started).toContain('wf')
  expect((await jobs.unenqueued()).map((j) => j.id)).not.toContain('wf')
  // Started, but the note of it was lost: asking again is refused, and that counts as started.
  await query("UPDATE lb_jobs SET enqueued_at = NULL WHERE id = 'wf'")
  expect(await queue.enqueue('wf')).toBe(true)
  expect(started.filter((id) => id === 'wf')).toHaveLength(1)
  expect((await jobs.get('wf'))?.enqueued_at).toBeTruthy()
  await jobs.finish('wf', 'cancelled')
})

test('a run is tried again only while its job has not been claimed', async () => {
  const runtime = (execute: () => Promise<void>) => Object.assign(Object.create(WorkerRuntimeService.prototype), {
    jobs, execute, log: { error() {} },
  }) as WorkerRuntimeService
  await project('attempt')
  await job('attempt', { status: 'queued' })
  const unreachable = runtime(async () => { throw new Error('database unavailable') })
  await expect(unreachable.runJob('attempt')).rejects.toThrow('database unavailable')
  const failing = runtime(async () => {
    await jobs.claim('attempt', 'w:1')
    await jobs.finish('attempt', 'failed', 'model refused')
    throw new Error('model refused')
  })
  await failing.runJob('attempt')
  expect((await jobs.get('attempt'))?.status).toBe('failed')
})

test('redelivery with a fresh process identity interrupts the dead run and preserves terminal results', async () => {
  await project('restart')
  await job('restart', { status: 'running', worker_id: 'container:2:old', started_at: ago(1000) })
  expect(await jobs.interruptRedelivery('restart', 'container:2:new')).toBe(true)
  expect((await jobs.get('restart'))?.status).toBe('interrupted')
  expect(await jobs.interruptRedelivery('restart', 'container:2:third')).toBe(false)
})

test('job results merge, notifications are read by id, and cancel flags read back as booleans', async () => {
  await project('notes')
  await job('notes', { status: 'running', worker_id: 'w', started_at: ago(1000) })
  await jobs.updateRecovery('notes', { sourceStatus: 'saved' })
  await jobs.finish('notes', 'succeeded', undefined, { appGenerated: true })
  expect((await jobs.get('notes'))?.result).toEqual({ sourceStatus: 'saved', appGenerated: true, notification: 'completed' })
  expect((await jobs.notifications('u')).map((n) => n.id)).toContain('notes')
  await jobs.readNotifications('u', ['notes'])
  expect((await jobs.notifications('u')).map((n) => n.id)).not.toContain('notes')
  expect(await jobs.cancelRequested('notes')).toBe(false)
  expect(await jobs.cancelRequested('missing')).toBe(true)
})

test('transcript reader drains SDK output after final save without cancelling or saving late chunks', async () => {
  let controller!: ReadableStreamDefaultController<any>
  let final = false, saves = 0
  const stream = new ReadableStream({ start(c) { controller = c } })
  const service = new TurnService({} as any, {} as any, {} as any, {} as any)
  const reading = (service as any).persist(stream, [], async () => { saves++ }, () => final)
  controller.enqueue({ type: 'start', messageId: 'message' })
  controller.enqueue({ type: 'text-start', id: 'text' })
  controller.enqueue({ type: 'text-delta', id: 'text', delta: 'before' })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(saves).toBeGreaterThan(0)
  const saved = saves
  final = true
  controller.enqueue({ type: 'text-delta', id: 'text', delta: 'after' })
  await new Promise(resolve => setTimeout(resolve, 10))
  controller.enqueue({ type: 'text-end', id: 'text' })
  controller.enqueue({ type: 'finish' })
  controller.close()
  await reading
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(saves).toBe(saved)
})
