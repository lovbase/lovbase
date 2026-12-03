import { Injectable } from '../../di'
import type { Plan } from '@lovbase/core/plans'
import { effectivePlan } from '@lovbase/core/billing'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { bool } from '../../database/sql'

export type Account = { isAdmin: boolean; plan: Plan }
export type AccountRow = {
  id: string; email: string; name: string; isAdmin: boolean; plan: Plan; createdAt: string
  projects: number; used: number; bonus: number; periodStart: string | null
}

/** Reads and writes on Better Auth's `user` table plus the columns the platform added to it. */
@Injectable()
export class AccountsService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService) {}

  async get(userId: string): Promise<Account | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT "isAdmin", plan, stripe_subscription_id, stripe_paid_start, stripe_paid_until FROM "user" WHERE id = $1`, [userId])
    return r.rows[0] ? { isAdmin: bool(r.rows[0].isAdmin), plan: effectivePlan(r.rows[0]) } : null
  }

  /** Only call with an identity already verified by an authentication provider. */
  async identity(userId: string) {
    await this.schema.ready()
    const r = await this.pool.query('SELECT id,email,name,image,"isAdmin",plan,stripe_subscription_id,stripe_paid_start,stripe_paid_until FROM "user" WHERE id=$1', [userId])
    if (!r.rows[0]) return undefined
    const { stripe_subscription_id: _subscriptionId, stripe_paid_until: _paidUntil, stripe_paid_start: _paidStart, ...user } = r.rows[0]
    return { ...user, isAdmin: bool(user.isAdmin), plan: effectivePlan(r.rows[0]) } as import('../auth/access.service').SessionUser
  }

  async promoteAdmin(userId: string) {
    await this.pool.query(`UPDATE "user" SET "isAdmin" = 1 WHERE id = $1`, [userId])
  }

  async setAdmin(userId: string, isAdmin: boolean) {
    await this.pool.query(`UPDATE "user" SET "isAdmin" = $2 WHERE id = $1`, [userId, isAdmin])
  }

  async list(): Promise<AccountRow[]> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT u.id, u.email, u.name, u."isAdmin", u.plan, u."createdAt", u.credits_bonus, u.period_start,
        (SELECT count(*) FROM lb_projects p WHERE p.owner_id = u.id) AS projects,
        (SELECT coalesce(sum(c.credits), 0) FROM lb_credits c
          WHERE c.user_id = u.id AND c.created_at >= coalesce(u.period_start, strftime('%Y-%m-01T00:00:00.000Z', 'now'))) AS used
      FROM "user" u ORDER BY u."createdAt" DESC`)
    return r.rows.map((x) => ({
      id: x.id, email: x.email, name: x.name, isAdmin: bool(x.isAdmin), plan: x.plan, createdAt: x.createdAt,
      projects: x.projects, used: x.used, bonus: x.credits_bonus, periodStart: x.period_start,
    }))
  }
}
