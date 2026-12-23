import type { WorkspaceId } from '../workspaces/workspace.types'
import type { Queryable } from '../../database/pool.provider'
import { bool } from '../../database/sql'

// Every caller runs inside one platform-database transaction. Transactions are serialized, so the
// reads below are exclusive without row locks (they used to take credits:<workspaceId> and FOR UPDATE).

export async function walletReady(db: Queryable, workspaceId: WorkspaceId) {
  const r = await db.query('SELECT credits_bonus,wallet_lots_ready FROM lb_workspaces WHERE id=$1', [workspaceId])
  if (!r.rows[0]) throw new Error('Account not found')
  if (bool(r.rows[0].wallet_lots_ready)) return
  // Never guess which historical purchases paid for past usage. Protect the opening balance.
  const amount = Math.max(0, r.rows[0].credits_bonus)
  if (amount) await db.query(`INSERT INTO lb_wallet_lots(workspace_id,source,credits,remaining) VALUES($1,'legacy',$2,$2)`, [workspaceId, amount])
  await db.query('UPDATE lb_workspaces SET wallet_lots_ready=1 WHERE id=$1', [workspaceId])
}

export async function refreshWallet(db: Queryable, workspaceId: WorkspaceId) {
  await db.query(`UPDATE lb_workspaces SET credits_bonus=(SELECT coalesce(sum(remaining),0) FROM lb_wallet_lots WHERE workspace_id=$1),
    paid_credit_locked=(credit_debt>0) WHERE id=$1`, [workspaceId])
}

export async function addWalletGrant(db: Queryable, workspaceId: WorkspaceId, grantId: string | number, amount: number, source: string) {
  await walletReady(db, workspaceId)
  if (amount < 0) {
    await spendLots(db, workspaceId, -amount, `admin:${grantId}`, true)
    return
  }
  const u = await db.query('SELECT credit_debt FROM lb_workspaces WHERE id=$1', [workspaceId])
  const settled = source === 'purchase' ? Math.min(amount, u.rows[0].credit_debt) : 0
  await db.query(`INSERT INTO lb_wallet_lots(workspace_id,grant_id,source,credits,remaining,debt_settled)
    VALUES($1,$2,$3,$4,$5,$6)`, [workspaceId, grantId, source, amount, amount - settled, settled])
  if (settled) {
    await db.query(`INSERT INTO lb_credit_debt_entries(entry_key,workspace_id,delta,grant_id,reason)
      VALUES($1,$2,$3,$4,'purchase settles refund debt')`, [`purchase:${grantId}`, workspaceId, -settled, grantId])
    await db.query('UPDATE lb_workspaces SET credit_debt=credit_debt-$2 WHERE id=$1', [workspaceId, settled])
  }
  await refreshWallet(db, workspaceId)
}

/**
 * Paid FIFO first; gifts are separate lots. Locked purchased credits cannot fund new work.
 * Returns the part of `amount` the wallet could not cover.
 */
export async function spendLots(db: Queryable, workspaceId: WorkspaceId, amount: number, entryKey: string, admin = false): Promise<number> {
  await walletReady(db, workspaceId)
  const lots = await db.query(`SELECT l.* FROM lb_wallet_lots l JOIN lb_workspaces u ON u.id=l.workspace_id
    WHERE l.workspace_id=$1 AND l.remaining>0 AND ($2 OR NOT u.paid_credit_locked OR l.source<>'purchase')
    ORDER BY CASE WHEN l.source='purchase' THEN 0 ELSE 1 END,l.created_at,l.id`, [workspaceId, admin])
  for (const lot of lots.rows) {
    const debit = Math.min(amount, lot.remaining)
    if (!debit) break
    await db.query(`INSERT INTO lb_wallet_spends(entry_key,lot_id,credits) VALUES($1,$2,$3)`, [entryKey, lot.id, debit])
    await db.query('UPDATE lb_wallet_lots SET remaining=remaining-$2,consumed=consumed+$2 WHERE id=$1', [lot.id, debit])
    amount -= debit
  }
  await refreshWallet(db, workspaceId)
  return amount
}
