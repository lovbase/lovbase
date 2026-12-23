import { StorageReconciler } from '../storage/storage-reconciler.service'
import { GenerationService } from '../agent/generation.service'
import { AppOperationsService } from '../development/app-operations.service'
import { ConversationService } from '../projects/conversation.service'
import { AccessService } from '../auth/access.service'
import type { WorkspaceId } from '../workspaces/workspace.types'
import { AccountsService } from '../accounts/accounts.service'
import { Inject, Injectable, Optional, type OnApplicationShutdown, type OnModuleInit } from '../../di'
import { Logger } from '../../common/logger'
import { ConfigService } from '../../config/config.service'
import { AppsService } from '../apps/apps.service'
import { RatesService } from '../billing/rates.service'
import { BillingService } from '../billing/billing.service'
import { RefundsService } from '../billing/refunds.service'
import { OverageService } from '../billing/overage.service'
import { StorageUsageService } from '../limits/storage-usage.service'
import { LlmService } from '../llm/llm.service'
import { ProjectsService } from '../projects/projects.service'
import { AttachmentsService } from '../storage/attachments.service'
import { SandboxService } from '../sandbox/sandbox.service'
import { SandboxLeaseService, type SandboxLease } from '../sandbox/sandbox-lease.service'
import { TurnService, type LiveTurn } from '../agent/turn.service'
import { AgentService } from '../agent/agent.service'
import { JobQueueService, type ContainerReleaseData, type ScheduledTask } from './job-queue.service'
import { CLOUDFLARE, type CloudflareBindings } from '../../runtime/cloudflare'
import { JobRepository } from './job.repository'
import type { JobRow, TurnRecovery } from './job.types'
import { ComputersService } from '../computers/computers.service'
import { isOutOfCredits } from '../credits/credits.service'

const CANCEL_POLL_MS = 2_000

/** How often a running job says it is alive. Well inside HEARTBEAT_TIMEOUT_MS. */
const HEARTBEAT_MS = 10_000

/** A Queue message: look at the scheduled tasks that have come due. Jobs were sent this way too, and
 *  one sent before the change to Workflows still runs. */
export type JobMessage = { jobId: string } | { task: 'due' }

/**
 * Executes jobs (agent turns and app operations) and the platform's periodic maintenance.
 *
 * Locally (development, tests) it is part of the one server process: deliveries arrive as
 * calls from JobQueueService and maintenance runs on timers. On Cloudflare there are no timers: a
 * Workflow instance runs each job (`runJob`), and the Worker hands it Queue messages (`handle`) and
 * Cron Trigger ticks (`tick`).
 */
@Injectable()
export class WorkerRuntimeService implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger('worker')
  private readonly workerId = `${typeof process !== 'undefined' ? process.pid : 'worker'}:${crypto.randomUUID()}`
  private readonly active = new Map<string, string>()
  private readonly timers: ReturnType<typeof setInterval>[] = []
  private readonly pending: string[] = []
  private running = 0
  private stopped = false

  constructor(
    private readonly cfg: ConfigService,
    private readonly jobs: JobRepository,
    private readonly queues: JobQueueService,
    private readonly turns: TurnService,
    private readonly projects: ProjectsService,
    private readonly apps: AppsService,
    private readonly llm: LlmService,
    private readonly rates: RatesService,
    private readonly attachments: AttachmentsService,
    private readonly leases: SandboxLeaseService,
    private readonly sandbox: SandboxService,
    private readonly agent: AgentService,
    private readonly conversation: ConversationService,
    private readonly operations: AppOperationsService,
    private readonly accounts: AccountsService,
    private readonly access: AccessService,
    private readonly generation: GenerationService,
    private readonly storageReconciler: StorageReconciler,
    private readonly billing: BillingService,
    private readonly refunds: RefundsService,
    private readonly overage: OverageService,
    private readonly storageUsage: StorageUsageService,
    @Optional() @Inject(CLOUDFLARE) private readonly cf?: CloudflareBindings,
    @Optional() private readonly computers?: ComputersService,
  ) {}

  async onModuleInit() {
    // On Cloudflare the Worker drives everything through `runJob`, `handle` and `tick`.
    if (this.cf?.JOBS) return
    this.queues.onDeliver((jobId) => this.deliver(jobId))
    const every = (ms: number, fn: () => Promise<unknown>, name: string) => {
      const t = setInterval(() => { void fn().catch((error) => this.log.error(`${name}: ${error instanceof Error ? error.message : String(error)}`)) }, ms)
      ;(t as { unref?: () => void }).unref?.()
      this.timers.push(t)
    }
    every(5_000, () => this.queues.reconcile(), 'jobs.reconcile')
    every(15_000, () => this.reapLeases(), 'container.reap')
    every(5_000, () => this.runDue(), 'scheduled')
    every(60_000, () => this.entitlements(), 'entitlements.reconcile')
    every(60_000, () => this.usageBilling(), 'usage.billing')
    every(300_000, () => this.storageReconciler.reconcile(), 'storage.reconcile')
    await this.storageReconciler.reconcile().catch(error=>this.log.error(`Initial storage inventory failed; retry scheduled: ${error instanceof Error ? error.message : String(error)}`))
    await this.refunds.retry().catch((error) => this.log.error(`refunds: ${String(error)}`))
    await this.queues.reconcile().catch((error) => this.log.error(`jobs.reconcile: ${String(error)}`))
    this.log.log(`ready as ${this.workerId}, concurrency ${this.cfg.env.TURN_WORKER_CONCURRENCY}`)
  }

  /** Local delivery: run now if there is room, otherwise when a running job ends. */
  private deliver(jobId: string) {
    if (this.stopped) return
    if (jobId === '__due__') { void this.runDue().catch(() => {}); return }
    if (this.active.has(jobId) || this.pending.includes(jobId)) return
    this.pending.push(jobId)
    this.drain()
  }

  private drain() {
    while (!this.stopped && this.running < this.cfg.env.TURN_WORKER_CONCURRENCY && this.pending.length) {
      const jobId = this.pending.shift()!
      this.running++
      void this.execute(jobId)
        .catch((error) => this.log.error(`job ${jobId} failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => { this.running--; this.drain() })
    }
  }

  /** A Queue message (Cloudflare). A throw lets the Queue retry. */
  async handle(message: JobMessage) {
    if ('task' in message) return this.runDue()
    return this.runJob(message.jobId)
  }

  /**
   * One job, from claiming it to its end (Cloudflare). Resolves when the job is settled, whichever way
   * it went; throws only when it was never started, so that whoever called can try again.
   */
  async runJob(jobId: string) {
    try { await this.execute(jobId) } catch (error) {
      this.log.error(`job ${jobId} failed: ${error instanceof Error ? error.message : String(error)}`)
      // Once claimed, a job is settled in the database, and running it again could only interrupt it.
      // Still queued, nothing has happened yet and nobody else will come for it.
      if ((await this.jobs.get(jobId))?.status === 'queued') throw error
    }
  }

  /** The per-minute Cron Trigger (Cloudflare): everything the local timers do. */
  async tick(scheduledTime = Date.now()) {
    const each = async (name: string, fn: () => Promise<unknown>) => {
      try { await fn() } catch (error) { this.log.error(`${name}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    await each('jobs.reconcile', () => this.queues.reconcile())
    await each('container.reap', () => this.reapLeases())
    await each('scheduled', () => this.runDue())
    await each('entitlements.reconcile', () => this.entitlements())
    await each('usage.billing', () => this.usageBilling(new Date(scheduledTime)))
    if (new Date(scheduledTime).getUTCMinutes() % 5 === 0) await each('storage.reconcile', () => this.storageReconciler.reconcile())
  }

  private async entitlements() {
    await this.refunds.retry()
    await this.billing.retrySync()
    await this.generation.reconcile()
  }

  /** Usage past the plan. On its own, so that nothing above can hold back a bill or an alert. */
  private async usageBilling(now = new Date()) {
    await this.storageUsage.measure(now)
    await this.overage.run()
  }

  /** Scheduled tasks that have come due (releasing warm containers). */
  private async runDue() {
    for (const task of await this.queues.takeDue()) {
      try {
        if (task.kind === 'container.release') await this.releaseWarm(task.data)
      } catch (error) {
        this.log.warn(`${task.key}: ${error instanceof Error ? error.message : String(error)}`)
        await this.queues.retryLater(task as ScheduledTask)
      }
    }
  }

  private async execute(jobId: string) {
    const row = await this.jobs.claim(jobId, this.workerId)
    if (!row) {
      // Delivered twice, or after its executor died: never run its side effects again.
      await this.jobs.interruptRedelivery(jobId, this.workerId)
      return
    }
    this.active.set(row.id, row.project_id)
    await this.queues.heartbeat(row.id, this.workerId)
    const beat = setInterval(() => { void this.queues.heartbeat(row.id, this.workerId).catch(() => {}) }, HEARTBEAT_MS)
    ;(beat as { unref?: () => void }).unref?.()
    let modelStarted = false
    let lease: SandboxLease | null = null
    let leaseLost = false
    let liveTurn: LiveTurn | undefined
    let cancelPoll: ReturnType<typeof setInterval> | undefined
    let leaseRenewal: ReturnType<typeof setInterval> | undefined
    try {
      if (await this.jobs.cancelRequested(row.id)) {
        await this.jobs.finish(row.id, 'cancelled')
        return
      }
      const user = await this.accounts.identity(row.user_id)
      if (!user) throw new Error('Account not found')
      // Asked again here: they may have left the workspace while the job waited.
      const ctx = await this.access.projectForUser({ user }, row.project_id)
      const project = ctx.project
      const [app, cfg] = await Promise.all([
        this.apps.get(row.project_id, row.app_id),
        row.input.operation || row.input.computerId ? null : this.llm.configFor({ userId: row.user_id, workspaceId: project.workspace_id }, row.input.tier),
      ])
      if (!cfg && !row.input.operation && !row.input.computerId) throw new Error('No model configured')
      // The user's own computer is the sandbox of its turns: no container, and no waiting for one.
      if (!row.input.computerId) await this.jobs.markWaitingCapacity(row.id, this.workerId)
      while (!lease && !row.input.computerId) {
        if (await this.jobs.cancelRequested(row.id)) {
          await this.jobs.finish(row.id, 'cancelled')
          return
        }
        lease = await this.leases.acquire(row.app_id, row.id, new Date(row.created_at).getTime(), await this.jobs.priorityFor(row.id))
        if (lease) {
          await this.sandbox.claimLease(lease.appId, lease.generation)
          await this.queues.cancelRelease(lease.appId, lease.generation)
        }
        else await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
      if (row.input.operation) {
        if (!await this.jobs.markRunning(row.id, this.workerId)) {
          await this.jobs.finish(row.id, 'cancelled'); return
        }
        modelStarted = true // Keep the successfully used sandbox warm; no model is invoked.
        leaseRenewal = setInterval(() => {
          if (lease) void this.leases.renew(lease).then(ok => { if (!ok) leaseLost = true }).catch(() => { leaseLost = true })
        }, this.cfg.env.SANDBOX_LEASE_RENEW_SECONDS * 1000)
        leaseRenewal.unref?.()
        const result = await this.operations.perform({ user: ctx.user, project, app }, row.input.operation)
        if (leaseLost) throw new Error('Sandbox lease lost; inspect application before retrying')
        await this.jobs.finish(row.id, 'succeeded', undefined, result)
        return
      }
      const turn = { runId: row.run_id, project, app, userId: row.user_id, stored: row.input.messages }
      const input = row.input.computerId
        ? { ...turn, open: (signal: AbortSignal) => this.computers!.open(row, signal) }
        : { ...turn, ...await this.cloudModel(row, project.workspace_id) }
      const before = row.input.computerId ? await this.apps.versions(row.app_id) : null
      if (!await this.jobs.markRunning(row.id, this.workerId)) {
        await this.jobs.finish(row.id, 'cancelled')
        return
      }
      modelStarted = true
      leaseRenewal = setInterval(() => {
        if (!lease) return
        void this.leases.renew(lease).then((renewed) => {
          if (renewed) return
          leaseLost = true
          this.turns.abort(row.project_id)
        }).catch(() => { /* the next renewal or lease TTL decides ownership */ })
      }, this.cfg.env.SANDBOX_LEASE_RENEW_SECONDS * 1000)
      leaseRenewal.unref?.()
      cancelPoll = setInterval(() => {
        void this.jobs.cancelRequested(row.id).then((cancel) => {
          if (cancel) this.turns.abort(row.project_id)
        })
      }, CANCEL_POLL_MS)
      cancelPoll.unref?.()
      const live = await this.turns.start(input)
      liveTurn = live
      await live.done
      // The source came in through other requests, so whether it changed is read back here.
      if (before) live.touched = (await this.apps.versions(row.app_id)).sourceVersion > before.sourceVersion
      if (leaseLost) {
        await this.jobs.finish(row.id, 'interrupted', 'Sandbox lease was lost')
        return
      }
      if (live.outOfCredits || await this.jobs.creditExhausted(row.run_id)) {
        await this.finishCreditExhaustion(row, live.touched, live.chatSaved !== false)
      }
      else if (await this.jobs.cancelRequested(row.id)) await this.jobs.finish(row.id, 'cancelled')
      else if (live.error) await this.jobs.finish(row.id, 'failed', String(live.error))
      else {
        if (live.touched) {
          await this.jobs.markFinalizing(row.id, this.workerId)
          if (row.input.computerId) await this.computers!.finishBuild(project.id, row.app_id)
          else await this.agent.finishBuild(project, row.app_id)
        }
        await this.jobs.finish(row.id, 'succeeded', undefined, {
          appGenerated: live.touched,
        })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isOutOfCredits(error) || await this.jobs.creditExhausted(row.run_id)) {
        await this.finishCreditExhaustion(row, liveTurn?.touched ?? false, liveTurn?.chatSaved !== false)
        return
      }
      await this.jobs.finish(row.id, modelStarted ? 'interrupted' : 'failed', message)
      await this.turns.abort(row.project_id)
      throw error
    } finally {
      if (cancelPoll) clearInterval(cancelPoll)
      if (leaseRenewal) clearInterval(leaseRenewal)
      if (lease) {
        const warmUntil = Date.now() + this.cfg.env.CONTAINER_WARM_GRACE_SECONDS * 1000
        const warmed = modelStarted && !leaseLost && await this.leases.markWarm(lease, warmUntil).catch(() => false)
        if (warmed) {
          const { sourceVersion } = await this.apps.versions(row.app_id)
          await this.queues.scheduleRelease({ appId: row.app_id, generation: lease.generation, expectedSourceVersion: sourceVersion }, warmUntil)
        } else if (await this.leases.beginRelease(lease).catch(() => false)) {
          const stopped = await this.sandbox.stop(row.app_id).then(() => true).catch((error) => {
            this.log.warn(`stop ${row.app_id}: ${String(error)}`); return false
          })
          if (stopped) {
            await this.leases.release(lease).catch((error) => this.log.warn(`release ${row.app_id}: ${String(error)}`))
            this.sandbox.clearLease(row.app_id, lease.generation)
          }
        }
      }
      clearInterval(beat)
      await this.queues.endHeartbeat(row.id)
      this.active.delete(row.id)
    }
  }

  private async cloudModel(row: JobRow, workspaceId: WorkspaceId) {
    const cfg = await this.llm.configFor({ userId: row.user_id, workspaceId }, row.input.tier)
    if (!cfg) throw new Error('No model configured')
    const [forModel, pricer] = await Promise.all([
      this.attachments.rehydrate(row.input.messages),
      this.rates.pricerFor(cfg.model, cfg.tier),
    ])
    return { cfg, forModel, pricer, byok: cfg.source === 'user' }
  }

  private async finishCreditExhaustion(row: JobRow, touched: boolean, chatSaved: boolean) {
    const startedAt = Date.now()
    const app = await this.apps.get(row.project_id, row.app_id)
    const recovery: TurnRecovery = {
      terminationReason: 'out_of_credits', sourceStatus: 'saving',
      finalizingStartedAt: startedAt, hadPreview: !!app.snap_at,
    }
    await this.jobs.markFinalizing(row.id, this.workerId)
    await this.jobs.updateRecovery(row.id, recovery)
    try {
      let chatError: unknown = chatSaved ? null : new Error('Conversation could not be saved')
      try { await this.conversation.sealChat(row.project_id, 'out_of_credits') }
      catch (error) { chatError = error }
      // A transcript failure must never prevent a separate attempt to make the code durable.
      if (touched) await this.sandbox.snapshot(row.app_id, files => this.apps.saveSnapshot(row.app_id, files))
      if (chatError) throw chatError
      recovery.sourceStatus = 'saved'
      const versions = await this.apps.versions(row.app_id)
      recovery.sourceVersion = versions.sourceVersion
      this.log.log(`credits recovery ${row.id}: source saved in ${Date.now() - startedAt}ms`)
      if (!touched || versions.snapshotVersion >= versions.sourceVersion || !this.cfg.snapshotsConfigured) {
        recovery.previewStatus = versions.snapshotVersion >= versions.sourceVersion && app.snap_at ? 'ready' : 'unchanged'
      } else {
        recovery.previewStatus = 'saving'
        recovery.previewStartedAt = Date.now()
        await this.jobs.updateRecovery(row.id, recovery)
        try {
          const result = await this.sandbox.snapshotBuild(row.app_id, 30_000)
          if (result.ok) {
            await this.apps.markSnapshotted(row.app_id, versions.sourceVersion)
            recovery.previewStatus = 'ready'
          } else {
            recovery.previewStatus = 'timedOut' in result && result.timedOut ? 'timed_out' : 'failed'
            if ('cleanupFailed' in result && result.cleanupFailed) {
              recovery.hadPreview = false // A failed rollback cannot promise a usable old preview.
              await this.apps.markRuntime(row.app_id, 'snapshot_failed')
            }
          }
        } catch (error) {
          recovery.previewStatus = 'failed'
          this.log.warn(`credits recovery ${row.id}: preview failed: ${String(error)}`)
        }
      }
    } catch (error) {
      recovery.sourceStatus = 'failed'
      this.log.error(`credits recovery ${row.id}: source save failed: ${String(error)}`)
    }
    await this.jobs.finish(row.id, 'interrupted', 'out_of_credits', recovery)
    this.log.log(`credits recovery ${row.id}: finished in ${Date.now() - startedAt}ms, preview=${recovery.previewStatus ?? 'skipped'}`)
  }

  private async reapLeases() {
    for (const lease of await this.leases.stale()) {
      if (!await this.leases.claimStale(lease)) continue
      let stopped = false
      try {
        await this.sandbox.claimLease(lease.appId, lease.generation)
        await this.sandbox.stop(lease.appId)
        stopped = true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('stale sandbox generation')) {
          const released = await this.leases.forceRelease(lease).catch(() => false)
          this.sandbox.clearLease(lease.appId, lease.generation)
          if (released) this.log.warn(`released stale generation ${lease.generation} from slot ${lease.slotId} for ${lease.appId}`)
        } else {
          this.log.warn(`reap stop ${lease.appId}: ${String(error)}`)
        }
      }
      if (!stopped) continue
      await this.leases.forceRelease(lease)
      this.sandbox.clearLease(lease.appId, lease.generation)
      this.log.warn(`reaped expired slot ${lease.slotId} for ${lease.appId} generation ${lease.generation}`)
    }
  }

  private async releaseWarm(data: ContainerReleaseData) {
    const lease = await this.leases.beginWarmRelease(data.appId, data.generation)
    if (!lease) return
    await this.sandbox.claimLease(data.appId, data.generation)
    const app = await this.apps.findById(data.appId)
    if (app) {
      const project = await this.projects.get(app.project_id)
      let versions = await this.apps.versions(app.id)
      const latest = await this.jobs.stateForProject(app.project_id)
      const exhausted = latest?.recovery?.terminationReason === 'out_of_credits'
        && (latest.recovery.sourceStatus === 'failed' || latest.recovery.sourceVersion === versions.sourceVersion)
      for (let attempt = 0; attempt < (exhausted ? 0 : 3) && versions.snapshotVersion < versions.sourceVersion; attempt++) {
        await this.agent.finishBuild(project, app.id)
        versions = await this.apps.versions(app.id)
        if (versions.snapshotVersion < versions.sourceVersion)
          await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1_000))
      }
      const finalized = await this.apps.findById(app.id)
      if (versions.snapshotVersion < versions.sourceVersion) await this.apps.markRuntime(app.id, 'snapshot_failed')
      else if (finalized?.snap_at) await this.apps.markRuntime(app.id, 'snapshot')
      else await this.apps.markRuntime(app.id, 'cold')
    }
    const stopped = await this.sandbox.stop(data.appId).then(() => true).catch((error) => {
      this.log.warn(`release stop ${data.appId}: ${String(error)}`); return false
    })
    if (!stopped) throw new Error(`Could not stop sandbox ${data.appId}`)
    await this.leases.release(lease)
    this.sandbox.clearLease(data.appId, data.generation)
  }

  async onApplicationShutdown() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    // Jobs still running are abandoned; their heartbeat stops and the next process settles them.
  }
}
