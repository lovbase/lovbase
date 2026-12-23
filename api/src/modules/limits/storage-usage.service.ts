import type { WorkspaceId } from '../workspaces/workspace.types'
import { Injectable } from '../../di'
import { CREDIT_COST_USD, storageOverageCredits, utcMonth } from '@lovbase/core/billing'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { Logger } from '../../common/logger'
import { CreditsService } from '../credits/credits.service'
import { LimitsService } from './limits.service'

const log = new Logger('storage-usage')

/** Accounts measured per tick. The tick runs every minute, so this covers a day many times over. */
const BATCH = 25

/**
 * Storage past what a paid plan includes, billed by the day. Once per UTC day each paid account is
 * measured; what it keeps beyond the included amount is added to the month in MB-days, and the
 * owner is charged the difference between what the month owes and what it was charged, like any
 * other usage: from the allowance, the prepaid balance, then the month's bill.
 *
 * With nothing left to pay from, nothing is deleted: LimitsService refuses new data, and the day is
 * let go. It must not wait for the owner to raise the spending limit and then appear on a bill for
 * days before they agreed to one.
 */
@Injectable()
export class StorageUsageService {
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly limits: LimitsService,
    private readonly credits: CreditsService,
  ) {}

  /** Measures the paid accounts not measured yet today. Safe to call as often as you like. */
  async measure(now = new Date()) {
    await this.schema.ready()
    const day = now.toISOString().slice(0, 10), period = utcMonth(now)
    const due = await this.pool.query(
      `SELECT u.id FROM lb_workspaces u LEFT JOIN lb_storage_usage s ON s.workspace_id = u.id AND s.period = $1
        WHERE u.plan <> 'free' AND (s.sampled_on IS NULL OR s.sampled_on < $2) ORDER BY u.id LIMIT ${BATCH}`,
      [period, day])
    for (const { id } of due.rows) {
      try { await this.measureAccount(id, period, day) }
      catch (error) { log.warn(`storage of ${id} not measured`, error) }
    }
  }

  private async measureAccount(workspaceId: WorkspaceId, period: string, day: string) {
    const u = await this.limits.usage(workspaceId)
    // A lapsed subscription is a free account again: over its limit it cannot write, and owes nothing.
    const over = u.plan === 'free' ? 0 : Math.max(0, u.used - u.limit) / 1024 / 1024
    // The day is claimed in the same statement that counts it, so two workers cannot both add it.
    const r = await this.pool.query(
      `INSERT INTO lb_storage_usage(workspace_id, period, mb_days, sampled_on) VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, period) DO UPDATE SET
         mb_days = lb_storage_usage.mb_days + excluded.mb_days, sampled_on = excluded.sampled_on, updated_at = ${NOW}
       WHERE lb_storage_usage.sampled_on < excluded.sampled_on
       RETURNING mb_days, billed_credits`,
      [workspaceId, period, over, day])
    if (!r.rows[0]) return
    const billed = Number(r.rows[0].billed_credits), owed = storageOverageCredits(Number(r.rows[0].mb_days))
    if (owed <= billed) return
    const { left, overage } = await this.credits.balanceOf(workspaceId)
    const charged = left <= 0 && overage.appsLeft <= 0 || await this.credits.charge(workspaceId, {
      kind: 'storage', credits: owed - billed, idempotencyKey: `storage:${workspaceId}:${period}:${owed}`, note: period,
      costUsd: (owed - billed) * CREDIT_COST_USD,
    })
    // Recorded only once it is in the ledger or let go. The key above makes a repeat of the same amount harmless.
    if (charged) await this.pool.query('UPDATE lb_storage_usage SET billed_credits = $3 WHERE workspace_id = $1 AND period = $2', [workspaceId, period, owed])
  }
}
