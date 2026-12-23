import { createHash, randomBytes } from 'node:crypto'
import { effectivePlan } from '@lovbase/core/billing'
import { Injectable } from '../../di'
import { DomainError, Forbidden, NotFound, PlanLimit } from '../../common/errors'
import { randomId } from '../../common/ids'
import { InjectPool, type Pool, type PoolClient, type Queryable } from '../../database/pool.provider'
import { bool, isoIn, NOW } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import type { Workspace, WorkspaceId, WorkspaceRole } from './workspace.types'

export type WorkspaceMember = { userId: string; name: string; email: string; image: string | null; role: WorkspaceRole; joinedAt: string; credits30d: number }
export type Invite = { workspaceId: WorkspaceId; name: string; ownerName: string | null; invitedBy: string; members: number; joined: boolean }

/** How long an invitation link works. */
const INVITE_MS = 7 * 86_400_000
/** Workspaces without a plan one person may own, besides their personal one: room to set one up before paying. */
const MAX_UNPAID = 3

const digest = (token: string) => createHash('sha256').update(token).digest('hex')

/** SQL: the name of the person whose personal workspace `w` is. */
const PERSONAL_OWNER = `(SELECT coalesce(nullif(name, ''), email) FROM "user" WHERE id = w.personal_of)`

const SELECT = `SELECT w.id, w.name, w.personal_of, w.plan, w.stripe_subscription_id, w.stripe_paid_start, w.stripe_paid_until, m.role,
    (SELECT count(*) FROM lb_workspace_members WHERE workspace_id = w.id) AS members, ${PERSONAL_OWNER} AS owner_name
  FROM lb_workspace_members m JOIN lb_workspaces w ON w.id = m.workspace_id`

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toWorkspace = (r: any): Workspace => ({
  id: r.id as WorkspaceId, name: String(r.name ?? ''), ownerName: r.owner_name ?? null, personal: r.personal_of !== null, role: r.role, plan: effectivePlan(r), members: r.members,
})

/**
 * Workspaces and who is in them. A workspace owns projects and pays for everything done in them;
 * its price does not depend on how many people it has, because their usage is what it pays for.
 */
@Injectable()
export class WorkspacesService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService) {}

  /** Everything the person belongs to, their personal one first. */
  async listFor(userId: string): Promise<Workspace[]> {
    await this.schema.ready()
    const r = await this.pool.query(`${SELECT} WHERE m.user_id = $1 ORDER BY w.personal_of IS NOT $1, w.created_at, w.rowid`, [userId])
    return r.rows.map(toWorkspace)
  }

  /** The workspace as this person sees it, or null when they are not in it. */
  async forMember(userId: string, workspaceId: string): Promise<Workspace | null> {
    await this.schema.ready()
    const r = await this.pool.query(`${SELECT} WHERE m.user_id = $1 AND m.workspace_id = $2`, [userId, workspaceId])
    return r.rows[0] ? toWorkspace(r.rows[0]) : null
  }

  /** The one they last chose, or their personal one once they are no longer in it. */
  async activeFor(userId: string): Promise<Workspace | null> {
    await this.schema.ready()
    const r = await this.pool.query(`${SELECT} JOIN "user" u ON u.id = m.user_id
      WHERE m.user_id = $1 AND (w.id = u.active_workspace_id OR w.personal_of = $1)
      ORDER BY w.id IS u.active_workspace_id DESC LIMIT 1`, [userId])
    return r.rows[0] ? toWorkspace(r.rows[0]) : null
  }

  async switchTo(userId: string, workspaceId: string): Promise<Workspace> {
    const w = await this.forMember(userId, workspaceId)
    if (!w) throw new NotFound('Workspace not found')
    await this.pool.query('UPDATE "user" SET active_workspace_id = $2 WHERE id = $1', [userId, w.id])
    return w
  }

  /** A new workspace has no plan and no free allowance: work in it starts with a subscription. */
  async create(userId: string, name: string): Promise<Workspace> {
    const id = 'w' + randomId(15)
    await this.transaction(async (db) => {
      const unpaid = await db.query(`SELECT count(*) AS n FROM lb_workspaces w JOIN lb_workspace_members m ON m.workspace_id = w.id
        WHERE m.user_id = $1 AND m.role = 'owner' AND w.personal_of IS NULL AND w.plan = 'free'`, [userId])
      if (unpaid.rows[0].n >= MAX_UNPAID) throw new PlanLimit('Subscribe one of your other workspaces to Pro before making another')
      await db.query('INSERT INTO lb_workspaces(id, name) VALUES ($1, $2)', [id, cleanName(name)])
      await db.query(`INSERT INTO lb_workspace_members(workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, [id, userId])
      await db.query('UPDATE "user" SET active_workspace_id = $2 WHERE id = $1', [userId, id])
    })
    return (await this.forMember(userId, id))!
  }

  async rename(actor: Workspace, name: string) {
    assertWorkspaceOwner(actor)
    await this.pool.query('UPDATE lb_workspaces SET name = $2 WHERE id = $1', [actor.id, cleanName(name)])
  }

  /** Only an empty workspace that owes nothing: deleting one must not lose an app or a bill. */
  async remove(actor: Workspace) {
    assertWorkspaceOwner(actor)
    if (actor.personal) throw new DomainError('Your personal workspace cannot be deleted')
    await this.transaction(async (db) => {
      const r = await db.query(`SELECT stripe_subscription_id, stripe_status,
          (SELECT count(*) FROM lb_projects WHERE workspace_id = $1) AS projects,
          EXISTS (SELECT 1 FROM lb_overage WHERE workspace_id = $1 AND credits > 0 AND status IN ('open','billing','invoiced','failed')) AS owes
        FROM lb_workspaces WHERE id = $1`, [actor.id])
      const w = r.rows[0]
      if (!w) throw new NotFound('Workspace not found')
      if (w.projects) throw new DomainError('Delete its projects first')
      if (w.stripe_subscription_id && !['canceled', 'incomplete_expired'].includes(w.stripe_status)) throw new DomainError('Cancel its subscription first')
      if (bool(w.owes)) throw new DomainError('Its last usage has not been paid yet')
      await db.query('DELETE FROM lb_folders WHERE workspace_id = $1', [actor.id])
      await db.query('DELETE FROM lb_workspaces WHERE id = $1', [actor.id])
    })
  }

  /** Everyone in it. What each one's work cost in the last 30 days is for the owners to see. */
  async members(actor: Workspace): Promise<WorkspaceMember[]> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT u.id, u.name, u.email, u.image, m.role, m.created_at,
        (SELECT coalesce(sum(c.credits), 0) FROM lb_credits c WHERE c.workspace_id = $1 AND c.user_id = u.id AND c.created_at > $2) AS credits
      FROM lb_workspace_members m JOIN "user" u ON u.id = m.user_id
      WHERE m.workspace_id = $1 ORDER BY m.role = 'owner' DESC, m.created_at, m.rowid`, [actor.id, isoIn(-30 * 86_400_000)])
    return r.rows.map((x) => ({
      userId: x.id, name: x.name, email: x.email, image: x.image ?? null, role: x.role, joinedAt: x.created_at,
      credits30d: actor.role === 'owner' ? Number(x.credits) : 0,
    }))
  }

  /** The people who answer for the workspace's bill, for notices about it. */
  async owners(workspaceId: WorkspaceId): Promise<string[]> {
    const r = await this.pool.query(`SELECT user_id FROM lb_workspace_members WHERE workspace_id = $1 AND role = 'owner'`, [workspaceId])
    return r.rows.map((x) => String(x.user_id))
  }

  async setRole(actor: Workspace, userId: string, role: WorkspaceRole) {
    assertWorkspaceOwner(actor)
    if (userId === actor.id) throw new DomainError('A personal workspace stays with its owner')
    await this.transaction(async (db) => {
      if (role === 'member') await this.assertOwnerRemains(db, actor.id, userId)
      const r = await db.query('UPDATE lb_workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2 RETURNING user_id', [actor.id, userId, role])
      if (!r.rowCount) throw new NotFound('Member not found')
    })
  }

  /** An owner removes someone, or anyone leaves. */
  async removeMember(actor: Workspace, by: string, userId: string) {
    if (by !== userId) assertWorkspaceOwner(actor)
    if (userId === actor.id) throw new DomainError('A personal workspace stays with its owner')
    await this.transaction(async (db) => {
      await this.assertOwnerRemains(db, actor.id, userId)
      const r = await db.query('DELETE FROM lb_workspace_members WHERE workspace_id = $1 AND user_id = $2 RETURNING user_id', [actor.id, userId])
      if (!r.rowCount) throw new NotFound('Member not found')
      // The link they came in by must not let them back in.
      await db.query('DELETE FROM lb_workspace_invites WHERE workspace_id = $1', [actor.id])
    })
  }

  private async assertOwnerRemains(db: Queryable, workspaceId: WorkspaceId, without: string) {
    const r = await db.query(`SELECT user_id FROM lb_workspace_members WHERE workspace_id = $1 AND role = 'owner'`, [workspaceId])
    if (r.rows.every((x) => x.user_id === without)) throw new DomainError('Make someone else an owner first')
  }

  // ── Invitations ──

  /** A link that adds whoever opens it, shown once. It replaces the workspace's previous link. */
  async createInvite(actor: Workspace, by: string): Promise<{ token: string; expiresAt: string }> {
    assertWorkspaceOwner(actor)
    if (actor.plan === 'free') throw new PlanLimit('Inviting people needs the Pro plan')
    const token = randomBytes(24).toString('base64url'), expiresAt = isoIn(INVITE_MS)
    await this.pool.query(`INSERT INTO lb_workspace_invites(workspace_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (workspace_id) DO UPDATE SET token_hash = excluded.token_hash, created_by = excluded.created_by,
        expires_at = excluded.expires_at, created_at = ${NOW}`, [actor.id, digest(token), by, expiresAt])
    return { token, expiresAt }
  }

  /** Whether a link is out there, for the owners. The link itself cannot be shown again. */
  async inviteOf(actor: Workspace): Promise<{ expiresAt: string } | null> {
    if (actor.role !== 'owner') return null
    const r = await this.pool.query(`SELECT expires_at FROM lb_workspace_invites WHERE workspace_id = $1 AND expires_at > ${NOW}`, [actor.id])
    return r.rows[0] ? { expiresAt: r.rows[0].expires_at } : null
  }

  async revokeInvite(actor: Workspace) {
    assertWorkspaceOwner(actor)
    await this.pool.query('DELETE FROM lb_workspace_invites WHERE workspace_id = $1', [actor.id])
  }

  /** What a link leads to, for the page that asks before joining. */
  async invite(userId: string, token: string, db: Queryable = this.pool): Promise<Invite> {
    await this.schema.ready()
    const r = await db.query(`SELECT w.id, w.name, ${PERSONAL_OWNER} AS owner_name, coalesce(nullif(u.name, ''), u.email) AS invited_by, w.personal_of, w.plan, w.stripe_subscription_id, w.stripe_paid_start, w.stripe_paid_until,
        (SELECT count(*) FROM lb_workspace_members WHERE workspace_id = w.id) AS members,
        EXISTS (SELECT 1 FROM lb_workspace_members WHERE workspace_id = w.id AND user_id = $2) AS joined
      FROM lb_workspace_invites i JOIN lb_workspaces w ON w.id = i.workspace_id JOIN "user" u ON u.id = i.created_by
      WHERE i.token_hash = $1 AND i.expires_at > ${NOW}`, [digest(token), userId])
    const x = r.rows[0]
    if (!x || effectivePlan(x) === 'free') throw new NotFound('This invitation link no longer works. Ask for a new one.')
    return { workspaceId: x.id, name: x.name, ownerName: x.owner_name ?? null, invitedBy: x.invited_by, members: x.members, joined: bool(x.joined) }
  }

  async accept(userId: string, token: string): Promise<Workspace> {
    const id = await this.transaction(async (db) => {
      const { workspaceId } = await this.invite(userId, token, db)
      await db.query(`INSERT INTO lb_workspace_members(workspace_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`, [workspaceId, userId])
      await db.query('UPDATE "user" SET active_workspace_id = $2 WHERE id = $1', [userId, workspaceId])
      return workspaceId
    })
    return (await this.forMember(userId, id))!
  }

  private async transaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
    await this.schema.ready()
    const db = await this.pool.connect()
    try {
      await db.query('BEGIN')
      const out = await fn(db)
      await db.query('COMMIT')
      return out
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { db.release() }
  }
}

/** Billing, members and deletion are the owners'; members build. */
export function assertWorkspaceOwner(w: Pick<Workspace, 'role'>) {
  if (w.role !== 'owner') throw new Forbidden('Only an owner of this workspace can do that')
}

function cleanName(name: string) {
  const out = name.trim().slice(0, 60)
  if (!out) throw new DomainError('Name the workspace')
  return out
}

/** SQL: the person who answers for workspace `w`: its longest-standing owner. */
export const FIRST_OWNER = `(SELECT user_id FROM lb_workspace_members WHERE workspace_id = w.id AND role = 'owner' ORDER BY created_at, rowid LIMIT 1)`

/** SQL: `project` (an alias of lb_projects) is in a workspace that the person in this parameter belongs to. */
export const inMemberWorkspace = (project: string, userParam: string) =>
  `${project}.workspace_id IN (SELECT workspace_id FROM lb_workspace_members WHERE user_id = ${userParam})`
