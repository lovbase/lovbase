import { Injectable } from '../../di'
import { effectivePlan } from '@lovbase/core/billing'
import { planOf } from '@lovbase/core/plans'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { SchemaService } from '../../database/schema.service'
import { iso, isoIn } from '../../database/sql'
import { DomainError, Forbidden, NotFound, PlanLimit, TooManyRequests, Unauthorized } from '../../common/errors'
import { randomId } from '../../common/ids'
import { dummyHash, hashPassword, sha256Hex, verifyPassword } from './password'

// ── Sign-in members for a project's published apps ──
// A project's apps are either public (anyone with the link; the build carries a token that can
// only touch rows) or for members only (the build carries no token at all; each person signs in
// with a username and password the owner gave them, and gets a session token with a role).
// Roles are enforced by the data API, never only by the app's own interface.

export type AccessMode = 'public' | 'members'
export type Role = 'admin' | 'editor' | 'viewer'
export const ROLES: readonly Role[] = ['admin', 'editor', 'viewer']

export type Member = { id: string; username: string; name: string; role: Role; lastLoginAt: string | null; createdAt: string }
export type Session = { token: string; expiresAt: string; member: Member }

/** Session tokens say what they are, so the data API knows which table to look in. */
export const SESSION_PREFIX = 'lbm_'
/** Public apps' row-only token. The workspace API token (`lb_`) stays the owner's. */
export const APP_TOKEN_PREFIX = 'lba_'

const SESSION_MS = 30 * 24 * 3600_000
const MAX_FAILURES = 10
const LOCK_MS = 15 * 60_000

type ProjectRef = { id: string; workspace_id: string }

class Invalid extends DomainError {}
class Conflict extends DomainError { readonly status = 409 }

const toMember = (r: Record<string, unknown>): Member => ({
  id: String(r.id), username: String(r.username), name: String(r.name ?? ''), role: r.role as Role,
  lastLoginAt: (r.last_login_at as string | null) ?? null, createdAt: String(r.created_at),
})

function username(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (!/^[\p{L}\p{N}._@+-]{1,64}$/u.test(s)) throw new Invalid('Username: 1–64 letters, digits or . _ @ + -, no spaces')
  return s
}
function password(v: unknown): string {
  if (typeof v !== 'string' || v.length < 8 || v.length > 200) throw new Invalid('Password: at least 8 characters')
  return v
}
function role(v: unknown): Role {
  if (!ROLES.includes(v as Role)) throw new Invalid('Role must be admin, editor or viewer')
  return v as Role
}
function name(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v !== 'string' || v.length > 80) throw new Invalid('Name: at most 80 characters')
  return v.trim()
}

@Injectable()
export class AppMembersService {
  constructor(@InjectPool() private readonly pool: Pool, private readonly schema: SchemaService) {}

  /** Who may use the project's apps. Projects from before member sign-in have no row: public. */
  async access(projectId: string): Promise<AccessMode> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT mode FROM lb_app_access WHERE project_id = $1`, [projectId])
    return (r.rows[0]?.mode as AccessMode | undefined) ?? 'public'
  }

  /**
   * Switches a project between public and members-only. Going members-only also replaces the
   * workspace API token: apps published before this change carried it in their JavaScript, so
   * anyone who saved a copy could otherwise go on reading the data without signing in.
   */
  /**
   * Whether the project's apps can ask people to sign in. The sign-in screen lives in the generic
   * template's data client; apps made from a built-in template have their own client without one.
   */
  async supportsMembers(projectId: string): Promise<boolean> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT 1 FROM lb_template_instances WHERE project_id = $1 LIMIT 1`, [projectId])
    return r.rows.length === 0
  }

  async setAccess(projectId: string, mode: AccessMode): Promise<{ mode: AccessMode; tokenRotated: boolean }> {
    if (mode !== 'public' && mode !== 'members') throw new Invalid('Access must be public or members')
    if (mode === 'members' && !(await this.supportsMembers(projectId)))
      throw new Invalid('Apps made from this template cannot ask people to sign in yet')
    const before = await this.access(projectId)
    await this.pool.query(
      `INSERT INTO lb_app_access (project_id, mode) VALUES ($1, $2)
       ON CONFLICT (project_id) DO UPDATE SET mode = excluded.mode, updated_at = $3`, [projectId, mode, iso()])
    const rotate = mode === 'members' && before === 'public'
    if (rotate) await this.pool.query(`UPDATE lb_projects SET api_token = $2 WHERE id = $1`, [projectId, 'lb_' + randomId(32)])
    return { mode, tokenRotated: rotate }
  }

  /** The token a public build carries. Row reads and writes only, and refused once members-only. */
  async appToken(projectId: string): Promise<string> {
    await this.schema.ready()
    await this.pool.query(`INSERT INTO lb_app_access (project_id, mode) VALUES ($1, 'public') ON CONFLICT (project_id) DO NOTHING`, [projectId])
    await this.pool.query(`UPDATE lb_app_access SET app_token = $2 WHERE project_id = $1 AND app_token IS NULL`, [projectId, APP_TOKEN_PREFIX + randomId(32)])
    const r = await this.pool.query(`SELECT app_token FROM lb_app_access WHERE project_id = $1`, [projectId])
    return String(r.rows[0].app_token)
  }

  async byAppToken(token: string): Promise<{ projectId: string; mode: AccessMode } | null> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT project_id, mode FROM lb_app_access WHERE app_token = $1`, [token])
    return r.rows[0] ? { projectId: String(r.rows[0].project_id), mode: r.rows[0].mode as AccessMode } : null
  }

  async list(projectId: string): Promise<Member[]> {
    await this.schema.ready()
    const r = await this.pool.query(`SELECT * FROM lb_app_members WHERE project_id = $1 ORDER BY created_at, username`, [projectId])
    return r.rows.map(toMember)
  }

  /** The plan's cap on members per project, from the owner's plan; null is no cap. */
  async limit(project: ProjectRef): Promise<number | null> {
    const r = await this.pool.query(`SELECT * FROM lb_workspaces WHERE id = $1`, [project.workspace_id])
    return planOf(effectivePlan(r.rows[0] ?? { plan: 'free' })).appMembers
  }

  async create(project: ProjectRef, input: { username?: unknown; name?: unknown; role?: unknown; password?: unknown }): Promise<Member> {
    await this.schema.ready()
    const fields = { username: username(input.username), name: name(input.name), role: role(input.role ?? 'editor'), password: password(input.password) }
    const cap = await this.limit(project)
    if (cap !== null) {
      const n = Number((await this.pool.query(`SELECT count(*) AS n FROM lb_app_members WHERE project_id = $1`, [project.id])).rows[0].n)
      if (n >= cap) throw new PlanLimit(`This plan allows ${cap} members per app. Upgrade for unlimited members.`)
    }
    const id = 'm' + randomId(20)
    try {
      await this.pool.query(
        `INSERT INTO lb_app_members (id, project_id, username, name, role, password_hash) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, project.id, fields.username, fields.name, fields.role, await hashPassword(fields.password)])
    } catch (err) {
      if (/unique|constraint/i.test(String((err as Error)?.message ?? err))) throw new Conflict('That username is already taken in this app')
      throw err
    }
    return this.get(project.id, id)
  }

  async get(projectId: string, id: string): Promise<Member> {
    const r = await this.pool.query(`SELECT * FROM lb_app_members WHERE project_id = $1 AND id = $2`, [projectId, id])
    if (!r.rows[0]) throw new NotFound('Member not found')
    return toMember(r.rows[0])
  }

  /**
   * Changes a member's name, role or password. A new password, or a lower role, ends their
   * sessions: someone who lost a laptop or a job should not stay signed in.
   */
  async update(projectId: string, id: string, patch: { name?: unknown; role?: unknown; password?: unknown }, by?: Member): Promise<Member> {
    const current = await this.get(projectId, id)
    const next = {
      name: patch.name === undefined ? current.name : name(patch.name),
      role: patch.role === undefined ? current.role : role(patch.role),
    }
    if (by && by.id === id && next.role !== current.role) throw new Forbidden('You cannot change your own role')
    await this.pool.query(`UPDATE lb_app_members SET name = $3, role = $4 WHERE project_id = $1 AND id = $2`, [projectId, id, next.name, next.role])
    if (patch.password !== undefined) {
      await this.pool.query(`UPDATE lb_app_members SET password_hash = $3, failed_logins = 0, locked_until = NULL WHERE project_id = $1 AND id = $2`,
        [projectId, id, await hashPassword(password(patch.password))])
    }
    if (patch.password !== undefined || next.role !== current.role) await this.endSessions(id)
    return this.get(projectId, id)
  }

  async remove(projectId: string, id: string, by?: Member): Promise<void> {
    if (by && by.id === id) throw new Forbidden('You cannot remove yourself')
    await this.get(projectId, id)
    await this.endSessions(id)
    await this.pool.query(`DELETE FROM lb_app_members WHERE project_id = $1 AND id = $2`, [projectId, id])
  }

  /**
   * Signs a member in. Ten wrong passwords in a row lock the account for fifteen minutes; the
   * error does not say whether it was the username or the password that was wrong.
   */
  async signIn(projectId: string, rawUsername: unknown, rawPassword: unknown): Promise<Session> {
    await this.schema.ready()
    const wrong = new Unauthorized('Wrong username or password')
    if (typeof rawUsername !== 'string' || typeof rawPassword !== 'string' || !rawPassword) throw wrong
    const r = await this.pool.query(`SELECT * FROM lb_app_members WHERE project_id = $1 AND username = $2`, [projectId, rawUsername.trim().toLowerCase()])
    const row = r.rows[0]
    if (!row) { await verifyPassword(rawPassword, await dummyHash()); throw wrong }
    if (row.locked_until && String(row.locked_until) > iso()) throw new TooManyRequests('Too many wrong passwords. Try again in 15 minutes.')
    if (!(await verifyPassword(rawPassword, String(row.password_hash)))) {
      const failures = Number(row.failed_logins ?? 0) + 1
      await this.pool.query(`UPDATE lb_app_members SET failed_logins = $2, locked_until = $3 WHERE id = $1`,
        [row.id, failures >= MAX_FAILURES ? 0 : failures, failures >= MAX_FAILURES ? isoIn(LOCK_MS) : null])
      throw wrong
    }
    await this.pool.query(`UPDATE lb_app_members SET failed_logins = 0, locked_until = NULL, last_login_at = $2 WHERE id = $1`, [row.id, iso()])
    const token = SESSION_PREFIX + randomId(40)
    const expiresAt = isoIn(SESSION_MS)
    await this.pool.query(`INSERT INTO lb_app_sessions (token_hash, member_id, project_id, expires_at) VALUES ($1, $2, $3, $4)`,
      [await sha256Hex(token), row.id, projectId, expiresAt])
    return { token, expiresAt, member: await this.get(projectId, String(row.id)) }
  }

  /** The member behind a session token, or null when it is unknown or expired. */
  async session(token: string): Promise<{ projectId: string; member: Member } | null> {
    await this.schema.ready()
    const r = await this.pool.query(
      `SELECT m.*, s.project_id AS session_project, s.expires_at FROM lb_app_sessions s JOIN lb_app_members m ON m.id = s.member_id
       WHERE s.token_hash = $1`, [await sha256Hex(token)])
    const row = r.rows[0]
    if (!row || String(row.expires_at) <= iso()) return null
    return { projectId: String(row.session_project), member: toMember(row) }
  }

  async signOut(token: string): Promise<void> {
    await this.pool.query(`DELETE FROM lb_app_sessions WHERE token_hash = $1`, [await sha256Hex(token)])
  }

  /** A member changing their own password stays signed in here and is signed out everywhere else. */
  async changeOwnPassword(projectId: string, member: Member, sessionToken: string, current: unknown, next: unknown): Promise<void> {
    const fresh = password(next)
    const r = await this.pool.query(`SELECT password_hash FROM lb_app_members WHERE project_id = $1 AND id = $2`, [projectId, member.id])
    if (!r.rows[0] || typeof current !== 'string' || !(await verifyPassword(current, String(r.rows[0].password_hash))))
      throw new Forbidden('The current password is wrong')
    await this.pool.query(`UPDATE lb_app_members SET password_hash = $3 WHERE project_id = $1 AND id = $2`, [projectId, member.id, await hashPassword(fresh)])
    await this.pool.query(`DELETE FROM lb_app_sessions WHERE member_id = $1 AND token_hash <> $2`, [member.id, await sha256Hex(sessionToken)])
  }

  private async endSessions(memberId: string) {
    await this.pool.query(`DELETE FROM lb_app_sessions WHERE member_id = $1`, [memberId])
  }
}
