import { Injectable, type OnApplicationShutdown } from '../../di'
import { Logger } from '../../common/logger'
import { Queue, QueueEvents } from 'bullmq'
import type { RedisOptions } from 'bullmq'
import Redis from 'ioredis'
import { ConfigService } from '../../config/config.service'
import { JobRepository } from './job.repository'

export const TURN_QUEUE = 'turns'
export const APP_OPERATION_QUEUE = 'app-operations'
export const MAINTENANCE_QUEUE = 'maintenance'
export const QUEUE_PREFIX = 'lb:q'
export const CANCEL_CHANNEL = 'lb:q:cancel'
export type ContainerReleaseData = { appId: string; generation: number; expectedSourceVersion: number }

export function bullConnection(url: string, blocking = false): RedisOptions {
  const parsed = new URL(url)
  const db = parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isFinite(db) ? db : 0,
    tls: parsed.protocol === 'rediss:' ? {} : undefined,
    enableOfflineQueue: blocking,
    maxRetriesPerRequest: blocking ? null : 1,
    connectTimeout: 1500,
    retryStrategy: blocking ? undefined : () => null,
  }
}

@Injectable()
export class JobQueueService implements OnApplicationShutdown {
  private readonly log = new Logger('job-queue')
  private readonly command: Redis
  readonly operations: Queue
  readonly turns: Queue
  readonly maintenance: Queue
  readonly events: QueueEvents

  constructor(private readonly cfg: ConfigService, private readonly jobs: JobRepository) {
    const quick = {
      lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
      connectTimeout: 1500, commandTimeout: 3000, retryStrategy: () => null,
    } as const
    this.command = new Redis(cfg.env.REDIS_URL, quick)
    this.command.on('error', () => {})
    this.operations = new Queue(APP_OPERATION_QUEUE, { connection: bullConnection(cfg.env.REDIS_URL), prefix: QUEUE_PREFIX })
    this.turns = new Queue(TURN_QUEUE, { connection: bullConnection(cfg.env.REDIS_URL), prefix: QUEUE_PREFIX })
    this.maintenance = new Queue(MAINTENANCE_QUEUE, { connection: bullConnection(cfg.env.REDIS_URL), prefix: QUEUE_PREFIX })
    this.events = new QueueEvents(TURN_QUEUE, { connection: bullConnection(cfg.env.REDIS_URL, true), prefix: QUEUE_PREFIX })
    this.events.on('failed', ({ jobId, failedReason }) => this.log.error(`job ${jobId} failed: ${failedReason}`))
  }

  async enqueue(jobId: string): Promise<boolean> {
    try {
      const row = await this.jobs.get(jobId)
      const queue = row?.input.operation ? this.operations : this.turns
      await queue.add(row?.input.operation ? 'app.execute' : 'turn.execute', { jobId }, {
        jobId, priority: await this.jobs.priorityFor(jobId), attempts: 1, removeOnComplete: 1000, removeOnFail: 5000,
      })
      if (row) await this.orderWaiting(queue, [{ id: jobId, priority: await this.jobs.priorityFor(jobId), createdAt: new Date(row.created_at).getTime() }])
      await this.jobs.markEnqueued(jobId)
      return true
    } catch (error) {
      this.log.warn(`enqueue ${jobId} deferred: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  async reconcile(): Promise<number> {
    const pending = await this.jobs.unenqueued()
    let sent = 0
    for (const job of pending) if (await this.enqueue(job.id)) sent++
    // A crashed worker can leave Postgres active after BullMQ finishes redelivery
    // or exhausts stalled retries. Never replay those jobs' side effects.
    for (const row of await this.jobs.unsettled()) {
      const queue = row.input.operation ? this.operations : this.turns
      const job = await queue.getJob(row.id)
      const state = await job?.getState()
      if (state !== 'completed' && state !== 'failed') continue
      await this.jobs.finish(row.id, row.cancel_requested_at ? 'cancelled' : 'interrupted',
        row.cancel_requested_at ? undefined : 'Worker stopped before recording the task result; please retry')
    }
    return sent
  }

  /** Atomically keep original enqueue time when aging or changing a plan. BullMQ's
   * default changePriority counter would otherwise put an aged Free job behind newer Pro jobs. */
  private async orderWaiting(queue: Queue, rows: {id: string; priority: number; createdAt: number}[]) {
    if (!rows.length) return
    const redis = await queue.client as unknown as Redis
    const args = rows.flatMap(row => [row.id, String(row.priority), String(row.createdAt / 1000)])
    await redis.eval(`
      for i = 1, #ARGV, 3 do
        if redis.call('ZSCORE', KEYS[1], ARGV[i]) then
          redis.call('ZADD', KEYS[1], tonumber(ARGV[i+1]) * 4294967296 + tonumber(ARGV[i+2]), ARGV[i])
          redis.call('HSET', KEYS[2] .. ARGV[i], 'priority', ARGV[i+1])
        end
      end
      return 1`, 2, queue.toKey('prioritized'), queue.toKey(''), ...args)
  }

  async refreshPriorities() {
    const rows = []
    for (const entry of await this.jobs.waiting()) {
      const row = await this.jobs.get(entry.id)
      if (!row) continue
      const priority = await this.jobs.priorityFor(row.id)
      rows.push({id: row.id, priority, createdAt: new Date(row.created_at).getTime()})
      for (const queue of [this.turns, this.operations]) {
        const job = await queue.getJob(row.id)
        if (job && await job.getState() === 'waiting') await job.changePriority({priority})
      }
    }
    for (const queue of [this.turns, this.operations]) await this.orderWaiting(queue, rows)
  }

  async cancel(jobId: string) {
    try {
      const row = await this.jobs.get(jobId)
      const job = await (row?.input.operation ? this.operations : this.turns).getJob(jobId)
      if (job && ['waiting', 'delayed', 'prioritized'].includes(await job.getState())) await job.remove()
    } catch (error) {
      this.log.warn(`could not remove queued job ${jobId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try { await this.command.publish(CANCEL_CHANNEL, jobId) } catch { /* database polling is authoritative */ }
  }

  releaseJobId(appId: string, generation: number) { return `release-${appId}-${generation}` }

  async scheduleRelease(data: ContainerReleaseData, warmUntil: number) {
    const jobId = this.releaseJobId(data.appId, data.generation)
    const existing = await this.maintenance.getJob(jobId)
    if (existing) {
      const state = await existing.getState()
      if (state === 'delayed') {
        await existing.changeDelay(Math.max(0, warmUntil - Date.now()))
        return
      }
      if (['completed', 'failed'].includes(state)) await existing.remove().catch(() => {})
      else return
    }
    await this.maintenance.add('container.release', data, {
      jobId, delay: Math.max(0, warmUntil - Date.now()), attempts: 3,
      backoff: { type: 'exponential', delay: 2_000 }, removeOnComplete: true, removeOnFail: 100,
    })
  }

  async cancelRelease(appId: string, generation: number) {
    const job = await this.maintenance.getJob(this.releaseJobId(appId, generation))
    if (job && ['delayed', 'waiting'].includes(await job.getState())) await job.remove().catch(() => {})
  }

  async onApplicationShutdown() {
    await Promise.allSettled([this.events.close(), this.operations.close(), this.turns.close(), this.maintenance.close()])
    this.command.disconnect()
  }
}
