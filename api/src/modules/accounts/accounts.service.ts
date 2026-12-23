import { Injectable } from '../../di'
import type { Plan } from '@lovbase/core/plans'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { bool } from '../../database/sql'
import type { SessionUser } from '../auth/access.service'
import type { WorkspaceId } from '../workspaces/workspace.types'
import { FIRST_OWNER, WorkspacesService } from '../workspaces/workspaces.service'

export type Account = { isAdmin: boolean }
/** A workspace and who answers for it, for the admin console. */
export type AccountRow = {
  id: WorkspaceId; workspace: string; personal: boolean; members: number
  userId: string; email: string; name: string; isAdmin: boolean; plan: Plan; createdAt: string
  projects: number; used: number; bonus: number; periodStart: string | null
}

/** Better Auth's `user` table: who people are. What they pay for is on their workspaces. */
@Injectable()
export class AccountsService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService, private readonly workspaces: WorkspacesService) {}

  async get(userId: string): Promise<Account | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT "isAdmin" FROM "user" WHERE id = $1`, [userId])
    return r.rows[0] ? { isAdmin: bool(r.rows[0].isAdmin) } : null
  }

  /** Only call with an identity already verified by an authentication provider. */
  async identity(userId: string): Promise<SessionUser | undefined> {
    await this.schema.ready()
    const r = await this.pool.query('SELECT id,email,name,image,"isAdmin" FROM "user" WHERE id=$1', [userId])
    const workspace = r.rows[0] && await this.workspaces.activeFor(userId)
    if (!workspace) return undefined
    return { ...r.rows[0], isAdmin: bool(r.rows[0].isAdmin), workspace }
  }

  async promoteAdmin(userId: string) {
    await this.pool.query(`UPDATE "user" SET "isAdmin" = 1 WHERE id = $1`, [userId])
  }

  async setAdmin(userId: string, isAdmin: boolean) {
    await this.pool.query(`UPDATE "user" SET "isAdmin" = $2 WHERE id = $1`, [userId, isAdmin])
  }

  /** Every workspace, with its first owner. */
  async list(): Promise<AccountRow[]> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT w.id, w.name AS workspace, w.personal_of, w.plan, w.created_at, w.credits_bonus, w.period_start,
        u.id AS user_id, u.email, u.name, u."isAdmin",
        (SELECT count(*) FROM lb_workspace_members WHERE workspace_id = w.id) AS members,
        (SELECT count(*) FROM lb_projects p WHERE p.workspace_id = w.id) AS projects,
        (SELECT coalesce(sum(c.credits), 0) FROM lb_credits c
          WHERE c.workspace_id = w.id AND c.created_at >= coalesce(w.period_start, strftime('%Y-%m-01T00:00:00.000Z', 'now'))) AS used
      FROM lb_workspaces w JOIN "user" u ON u.id = ${FIRST_OWNER} ORDER BY w.created_at DESC`)
    return r.rows.map((x) => ({
      id: x.id, workspace: x.workspace, personal: x.personal_of !== null, members: x.members,
      userId: x.user_id, email: x.email, name: x.name, isAdmin: bool(x.isAdmin), plan: x.plan, createdAt: x.created_at,
      projects: x.projects, used: x.used, bonus: x.credits_bonus, periodStart: x.period_start,
    }))
  }
}
