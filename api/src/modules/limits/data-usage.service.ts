import type { WorkspaceId } from '../workspaces/workspace.types'
import { Injectable, Optional, type OnApplicationShutdown } from '../../di'
import { CREDIT_COST_USD, dataApiExceeded, dataApiOverageCredits, dataApiPeriod, effectivePlan, type DataApiUsage } from '@lovbase/core/billing'
import { planOf, type DataApiAllowance } from '@lovbase/core/plans'
import type { RowUsage } from '@lovbase/core/projectdb'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { NotFound, PlanLimit } from '../../common/errors'
import { Logger } from '../../common/logger'
import { CreditsService } from '../credits/credits.service'

const log = new Logger('data-usage')

/** How long counts may sit in memory before they are added to the account's month. */
const FLUSH_MS = 30_000
/** How long a verdict on an account is trusted before it is read again. */
const CHECK_MS = 30_000
/** Verdicts kept per process; the oldest go first. */
const MAX_VERDICTS = 10_000

const ZERO: DataApiUsage = { requests: 0, rowsRead: 0, rowsWritten: 0 }
const add = (a: DataApiUsage, b: DataApiUsage): DataApiUsage => ({
  requests: a.requests + b.requests, rowsRead: a.rowsRead + b.rowsRead, rowsWritten: a.rowsWritten + b.rowsWritten,
})

const LABEL: Record<keyof DataApiAllowance, string> = {
  requests: 'requests', rowsRead: 'rows read', rowsWritten: 'rows written',
}

/**
 * The monthly data API allowance (`PlanSpec.dataApi`): what an account's apps may ask of their
 * databases, counted in the units Cloudflare bills — requests, rows read, rows written.
 *
 * Every call through the public data API is a platform database read and a project database call
 * already; writing a counter row on each would put a write on the one platform database for every
 * visitor of every app. So counts gather in memory and are added to `lb_data_usage` at most every
 * thirty seconds, and the verdict on an account is re-read as often. The allowance is therefore
 * soft by up to a minute of traffic per process, and an isolate that dies takes its last unsaved
 * seconds with it — both in the tenant's favour, neither enough to matter against a month.
 *
 * Past the allowance the excess is usage like any other, so a shop's busiest month is not the month
 * its system stops. What is owed is worked out for the whole month and charged as the difference to
 * what was charged before, whenever the verdict is re-read: at most one ledger row per account
 * every thirty seconds, never one per visitor. Calls are refused only once the included usage, the
 * wallet and what the owner agreed to be billed for (../credits/overage.ts) are all spent.
 *
 * Enforced on the hosted product only (`DATA=cloudflare`). Local development counts but never refuses.
 */
@Injectable()
export class DataUsageService implements OnApplicationShutdown {
  private pending = new Map<string, { workspaceId: WorkspaceId; period: string; usage: DataApiUsage }>()
  private flushedAt = Date.now()
  private flushing: Promise<void> | null = null
  private readonly verdicts = new Map<string, { at: number; period: string; refused: keyof DataApiAllowance | null }>()

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly cfg: ConfigService,
    private readonly schema: SchemaService,
    @Optional() private readonly credits?: CreditsService,
  ) {}

  get enforced() {
    return this.cfg.data === 'cloudflare'
  }

  /** Refuses the call when the month's allowance is used up and nothing is left to pay past it. */
  async assertWithin(workspaceId: WorkspaceId, now = new Date()) {
    if (!this.enforced) return
    const period = dataApiPeriod(now)
    let v = this.verdicts.get(workspaceId)
    if (!v || v.period !== period || now.getTime() - v.at > CHECK_MS) {
      const month = await this.month(workspaceId, period)
      const exceeded = dataApiExceeded(month.used, month.allowed)
      const refused = exceeded && !(await this.payOverage(workspaceId, period, month)) ? exceeded : null
      v = { at: now.getTime(), period, refused }
      this.verdicts.delete(workspaceId)
      this.verdicts.set(workspaceId, v)
      if (this.verdicts.size > MAX_VERDICTS) this.verdicts.delete(this.verdicts.keys().next().value!)
    }
    if (v.refused)
      throw new PlanLimit(`This app's monthly data API allowance (${LABEL[v.refused]}) is used up. The owner can upgrade or raise the spending limit; it resets next month.`)
  }

  /**
   * Charges what the month owes past its allowance and has not been charged yet. True while the
   * account can keep going: it has credits left, or room under its spending limit. The last charge
   * may go a little past both, like an agent turn does, bounded by one verdict's worth of traffic.
   */
  private async payOverage(workspaceId: WorkspaceId, period: string, month: { used: DataApiUsage; allowed: DataApiAllowance; billed: number }) {
    if (!this.credits) return false
    const balance = await this.credits.balanceOf(workspaceId)
    if (balance.left <= 0 && balance.overage.appsLeft <= 0) return false
    const owed = dataApiOverageCredits(month.used, month.allowed)
    if (owed <= month.billed) return true
    // Compare and set: of two processes that read the same month, one charges the difference. The
    // row may not exist yet when all of the month's use is still in this process's memory.
    await this.flush()
    const claimed = await this.pool.query(
      'UPDATE lb_data_usage SET billed_credits = $3 WHERE workspace_id = $1 AND period = $2 AND billed_credits = $4 RETURNING workspace_id',
      [workspaceId, period, owed, month.billed])
    if (!claimed.rowCount) return true
    const charged = await this.credits.charge(workspaceId, {
      kind: 'data_api', credits: owed - month.billed, idempotencyKey: `data:${workspaceId}:${period}:${owed}`, note: period,
      costUsd: (owed - month.billed) * CREDIT_COST_USD,
    })
    if (!charged) {
      // Not in the ledger: give the claim back so the next verdict charges it.
      await this.pool.query('UPDATE lb_data_usage SET billed_credits = $3 WHERE workspace_id = $1 AND period = $2 AND billed_credits = $4',
        [workspaceId, period, month.billed, owed])
    }
    return true
  }

  /** One call, and the rows it touched. A call that failed still counts as a request. */
  async record(workspaceId: WorkspaceId, rows: RowUsage | undefined, now = new Date()) {
    const period = dataApiPeriod(now)
    const key = `${workspaceId} ${period}`
    const entry = this.pending.get(key) ?? { workspaceId, period, usage: ZERO }
    entry.usage = add(entry.usage, { requests: 1, rowsRead: rows?.rowsRead ?? 0, rowsWritten: rows?.rowsWritten ?? 0 })
    this.pending.set(key, entry)
    if (now.getTime() - this.flushedAt >= FLUSH_MS) await this.flush()
  }

  /** This month so far, and what the plan allows: for the settings page. */
  async usage(workspaceId: WorkspaceId, now = new Date()) {
    const period = dataApiPeriod(now)
    return { period, enforced: this.enforced, ...(await this.month(workspaceId, period)) }
  }

  /**
   * Adds what has gathered in memory to the stored month. Concurrent callers share one flush.
   * Never throws: metering must not fail the visitor's call. What could not be saved goes back to
   * memory for the next flush, except for an account that no longer exists.
   */
  async flush() {
    if (this.flushing) return this.flushing
    this.flushedAt = Date.now()
    const batch = [...this.pending.values()]
    this.pending = new Map()
    if (!batch.length) return
    this.flushing = (async () => {
      await this.schema.ready()
      for (const e of batch) {
        try {
          await this.pool.query(
            `INSERT INTO lb_data_usage(workspace_id, period, requests, rows_read, rows_written) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (workspace_id, period) DO UPDATE SET
               requests = lb_data_usage.requests + excluded.requests,
               rows_read = lb_data_usage.rows_read + excluded.rows_read,
               rows_written = lb_data_usage.rows_written + excluded.rows_written,
               updated_at = ${NOW}`,
            [e.workspaceId, e.period, e.usage.requests, e.usage.rowsRead, e.usage.rowsWritten],
          )
        } catch (err) {
          if (/FOREIGN KEY/i.test(String((err as Error).message))) continue
          log.warn(`data usage for ${e.workspaceId} not saved yet`, err)
          const key = `${e.workspaceId} ${e.period}`
          const later = this.pending.get(key)
          this.pending.set(key, { ...e, usage: later ? add(later.usage, e.usage) : e.usage })
        }
      }
    })().catch((err) => log.warn('data usage flush failed', err)).finally(() => { this.flushing = null })
    return this.flushing
  }

  async onApplicationShutdown() {
    await this.flush().catch(() => {})
  }

  /** Stored usage plus what this process has not saved yet, against the owner's plan. */
  private async month(workspaceId: WorkspaceId, period: string) {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT u.plan, u.stripe_subscription_id, u.stripe_paid_until, u.stripe_paid_start,
              d.requests, d.rows_read, d.rows_written, d.billed_credits
         FROM lb_workspaces u LEFT JOIN lb_data_usage d ON d.workspace_id = u.id AND d.period = $2
        WHERE u.id = $1`,
      [workspaceId, period],
    )
    const row = r.rows[0]
    if (!row) throw new NotFound('Account not found')
    const stored: DataApiUsage = {
      requests: Number(row.requests ?? 0), rowsRead: Number(row.rows_read ?? 0), rowsWritten: Number(row.rows_written ?? 0),
    }
    const unsaved = this.pending.get(`${workspaceId} ${period}`)?.usage ?? ZERO
    return { used: add(stored, unsaved), allowed: planOf(effectivePlan(row)).dataApi, billed: Number(row.billed_credits ?? 0) }
  }
}
