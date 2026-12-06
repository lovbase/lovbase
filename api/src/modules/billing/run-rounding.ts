import { runCredits } from '@lovbase/core/billing'
import type { Pool } from '../../database/pool.provider'
import type { Charge } from './rates.service'

/**
 * Records a pending model request as measured, with the whole credits it adds to its run.
 *
 * A run is rounded up once (`runCredits` in core/src/billing.ts): this request pays the step by
 * which it moves the run's rounded-up total. The run's earlier requests are read and this one is
 * written in one transaction, so two requests of one run finishing together cannot both claim
 * the same step. Returns the credits set, or the stored ones when the request was already measured.
 */
export async function measureRequest(
  pool: Pool,
  r: { id: string; runId: string; usage: unknown; charge: Charge; pricing?: unknown },
): Promise<number> {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const prior = await db.query(
      `SELECT coalesce(sum(coalesce(raw_credits, credits)), 0) AS raw, coalesce(sum(credits), 0) AS charged
         FROM lb_model_requests WHERE run_id = $1 AND id <> $2 AND credits IS NOT NULL AND status IN ('measured', 'charged')`,
      [r.runId, r.id],
    )
    const credits = r.charge.raw > 0 || r.charge.credits > 0
      ? runCredits(Number(prior.rows[0].raw), Number(prior.rows[0].charged), r.charge.raw)
      : 0
    const updated = await db.query(
      `UPDATE lb_model_requests SET usage = $2, credits = $3, raw_credits = $4, cost_usd = $5,
              pricing = coalesce($6, pricing), status = 'measured'
        WHERE id = $1 AND status = 'pending'`,
      [r.id, JSON.stringify(r.usage), credits, r.charge.raw, r.charge.costUsd, r.pricing === undefined ? null : JSON.stringify(r.pricing)],
    )
    if (!updated.rowCount) {
      // Read on this connection: the platform database runs one transaction at a time.
      const stored = await db.query('SELECT credits FROM lb_model_requests WHERE id = $1', [r.id])
      await db.query('ROLLBACK')
      return Number(stored.rows[0]?.credits ?? 0)
    }
    await db.query('COMMIT')
    return credits
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    db.release()
  }
}
