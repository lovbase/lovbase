import type { Context, ErrorHandler, MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Container } from '../di'
import { DomainError, Forbidden, NotFound, TooManyRequests, Unauthorized } from '../common/errors'
import { Logger } from '../common/logger'
import { AccessService, type UserCtx } from '../modules/auth/access.service'
import { LimitsService } from '../modules/limits/limits.service'
import { APP_TOKEN_PREFIX, AppMembersService, SESSION_PREFIX, type Member } from '../modules/members/members.service'
import { ProjectsService } from '../modules/projects/projects.service'
import type { Project } from '../modules/projects/project.types'

/**
 * Who is calling the data API:
 * - `owner`: the workspace API token (the agent, MCP clients, the owner's own scripts) or the
 *   owner's Lovbase session. Rows and schema.
 * - `app`: a public app's build token. Rows only, and refused once the project is members-only.
 * - `member`: someone signed in to a members-only app. Rows, as far as their role allows.
 */
export type Caller = { kind: 'owner' } | { kind: 'app' } | { kind: 'member'; member: Member; token: string }

/** What middleware hands to handlers. */
export type HttpEnv = { Variables: { user: UserCtx; workspace: Project; caller: Caller } }
export type Ctx = Context<HttpEnv>

/**
 * One place where a thrown error becomes a response. Domain errors carry their own status;
 * anything else is ours, not the caller's: log it and say nothing useful to a stranger.
 */
export const onError: ErrorHandler<HttpEnv> = (err, c) => {
  if (err instanceof DomainError) return c.json({ error: err.message }, err.status as ContentfulStatusCode)
  if (err instanceof HTTPException) return err.getResponse()
  new Logger('http').error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  return c.json({ error: 'Internal server error' }, 500)
}

/**
 * A handler's return value as a response, the way the API has always answered: JSON, `201` for a
 * POST, and an empty body when there is nothing to say.
 */
export function reply(c: Ctx, value: unknown): Response {
  const status = c.req.method === 'POST' ? 201 : 200
  return value === undefined || value === null ? c.body(null, status) : c.json(value, status)
}

export class BadJson extends DomainError {
  readonly status = 400
}

/** Parse a JSON body, answering with the caller-facing message when it is not JSON. */
export async function readJson<T>(req: Request, invalid: string): Promise<T> {
  const raw = await req.text()
  try { return JSON.parse(raw) as T } catch { throw new BadJson(invalid) }
}

/** The bearer token of `Authorization: Bearer <token>`, if any. */
export const bearer = (req: Request) => req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]

/** A signed-in user, or 401. */
export const requireSession = (c: Container): MiddlewareHandler<HttpEnv> => {
  const access = c.get(AccessService)
  return async (ctx, next) => {
    ctx.set('user', await access.requireUser(ctx.req.raw.headers))
    await next()
  }
}

/**
 * Auth for the public data API: `Authorization: Bearer <api_token>`, or the session cookie of
 * someone in the project's workspace.
 * The route cannot run without a resolved workspace, so there is no path into a handler that
 * skipped the check.
 */
export const requireWorkspace = (c: Container): MiddlewareHandler<HttpEnv> => {
  const projects = c.get(ProjectsService), access = c.get(AccessService), limits = c.get(LimitsService), members = c.get(AppMembersService)
  return async (ctx, next) => {
    const r = await resolveWorkspace(ctx.req.param('workspaceId') ?? '', ctx.req.raw.headers, { projects, access, limits, members })
    ctx.set('workspace', r.project)
    ctx.set('caller', r.caller)
    await next()
  }
}

export async function resolveWorkspace(
  projectId: string,
  headers: Headers,
  deps: { projects: ProjectsService; access: AccessService; limits: LimitsService; members: AppMembersService },
): Promise<{ project: Project; caller: Caller }> {
  if (!deps.limits.allowRequest(projectId)) throw new TooManyRequests('too many requests for this workspace, slow down')
  const token = headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (token?.startsWith(SESSION_PREFIX)) {
    const s = await deps.members.session(token)
    // 401, not 403: the app's answer to an expired session is to ask the person to sign in again.
    if (!s || s.projectId !== projectId) throw new Unauthorized('Your session has ended. Please sign in again.')
    return { project: await deps.projects.get(projectId), caller: { kind: 'member', member: s.member, token } }
  }
  if (token?.startsWith(APP_TOKEN_PREFIX)) {
    const a = await deps.members.byAppToken(token)
    if (!a || a.projectId !== projectId) throw new Unauthorized('invalid token')
    if (a.mode === 'members') throw new Unauthorized('This app is for signed-in members. Please sign in.')
    return { project: await deps.projects.get(projectId), caller: { kind: 'app' } }
  }
  if (token) {
    const p = await deps.projects.findByApiToken(token)
    if (!p || p.id !== projectId) throw new Unauthorized('invalid token')
    return { project: p, caller: { kind: 'owner' } }
  }
  const user = await deps.access.currentUser(headers)
  if (user) {
    const ctx = await deps.access.projectForUser({ user }, projectId).catch((e) => { if (e instanceof NotFound) return null; throw e })
    if (ctx) return { project: await deps.projects.ensureApiToken(ctx.project), caller: { kind: 'owner' } }
  }
  throw new Unauthorized('missing Authorization: Bearer <api_token>')
}

/** Writing rows: everyone but a read-only member. */
export function assertCanWrite(caller: Caller) {
  if (caller.kind === 'member' && caller.member.role === 'viewer') throw new Forbidden('Your account can view but not change data')
}

/** Changing the schema: only the owner's token or session, never an app or a member. */
export function assertOwner(caller: Caller) {
  if (caller.kind !== 'owner') throw new Forbidden('Only the workspace owner can change the schema')
}

/** Managing members: the owner, or a member with the admin role. */
export function assertCanManageMembers(caller: Caller) {
  if (caller.kind === 'owner') return
  if (caller.kind === 'member' && caller.member.role === 'admin') return
  throw new Forbidden('Only an admin can manage members')
}
