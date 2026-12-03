import type { Context, ErrorHandler, MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Container } from '../di'
import { DomainError, TooManyRequests, Unauthorized } from '../common/errors'
import { Logger } from '../common/logger'
import { AccessService, type UserCtx } from '../modules/auth/access.service'
import { LimitsService } from '../modules/limits/limits.service'
import { ProjectsService } from '../modules/projects/projects.service'
import type { Project } from '../modules/projects/project.types'

/** What middleware hands to handlers. */
export type HttpEnv = { Variables: { user: UserCtx; workspace: Project } }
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
 * Auth for the public data API: `Authorization: Bearer <api_token>`, or the owner's session cookie.
 * The route cannot run without a resolved workspace, so there is no path into a handler that
 * skipped the check.
 */
export const requireWorkspace = (c: Container): MiddlewareHandler<HttpEnv> => {
  const projects = c.get(ProjectsService), access = c.get(AccessService), limits = c.get(LimitsService)
  return async (ctx, next) => {
    ctx.set('workspace', await resolveWorkspace(ctx.req.param('workspaceId') ?? '', ctx.req.raw.headers, { projects, access, limits }))
    await next()
  }
}

export async function resolveWorkspace(
  projectId: string,
  headers: Headers,
  deps: { projects: ProjectsService; access: AccessService; limits: LimitsService },
): Promise<Project> {
  if (!deps.limits.allowRequest(projectId)) throw new TooManyRequests('too many requests for this workspace, slow down')
  const token = headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (token) {
    const p = await deps.projects.findByApiToken(token)
    if (!p || p.id !== projectId) throw new Unauthorized('invalid token')
    return p
  }
  const user = await deps.access.currentUser(headers)
  if (user) {
    const p = await deps.projects.find(projectId)
    if (p && p.owner_id === user.id) return deps.projects.ensureApiToken(p)
  }
  throw new Unauthorized('missing Authorization: Bearer <api_token>')
}
