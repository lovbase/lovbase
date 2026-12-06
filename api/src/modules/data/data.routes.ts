import { Hono } from 'hono'
import type { Container } from '../../di'
import { assertCanManageMembers, assertCanWrite, assertOwner, readJson, requireWorkspace, type HttpEnv } from '../../http/kit'
import { DATA_CORS } from '../../common/cors'
import { DomainError, Unauthorized } from '../../common/errors'
import { AppMembersService } from '../members/members.service'
import { LimitsService } from '../limits/limits.service'
import { ProjectsService } from '../projects/projects.service'
import { ProjectDataService } from '../projectdb/project-data.service'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...DATA_CORS } })

const failed = (err: unknown) => {
  if (err instanceof DomainError) return json({ error: err.message }, err.status)
  throw err
}

// ── The public data API for one workspace ──
// This is what generated apps and third-party agents talk to. Each workspace has its own SQLite
// database: POST /sql reads and writes rows (never the schema, never Lovbase's own tables), and
// POST /schema changes the schema, one statement at a time, each one undoable by the owner.
//
// Mounted at `/api/data/:workspaceId` and at `/w/:workspaceId`, the original path, kept working
// for apps generated before the rename.
export function dataRoutes(c: Container) {
  const projects = c.get(ProjectsService), data = c.get(ProjectDataService), members = c.get(AppMembersService), limits = c.get(LimitsService)
  return new Hono<HttpEnv>()
    // No auth here on purpose: a browser never sends Authorization on a preflight.
    .options('/*', () => new Response(null, { status: 204, headers: DATA_CORS }))
    .get('/schema', requireWorkspace(c), (ctx) => {
      const p = ctx.get('workspace')
      return json({ workspace: p.id, dialect: 'sqlite', ir: p.ir, ddl: p.ddl, readOnly: !!p.read_only })
    })
    .post('/sql', requireWorkspace(c), async (ctx) => {
      const p = ctx.get('workspace')
      const body = await readJson<{ sql?: unknown; params?: unknown }>(ctx.req.raw, 'body must be JSON: {"sql": "...", "params": []}')
      if (typeof body.sql !== 'string') return json({ error: '"sql" must be a string' }, 400)
      const params = Array.isArray(body.params) ? body.params : []
      try {
        if (data.kindOf(body.sql, params) !== 'read') assertCanWrite(ctx.get('caller'))
        return json(await data.query(p, body.sql, params, 'app', { metered: true }))
      } catch (err) {
        return failed(err)
      }
    })
    /**
     * Schema changes for agents. Body: `{"sql": "CREATE TABLE …" | "ALTER TABLE …" | …}`, one
     * SQLite statement. Applied at once; the owner can undo it from the project's history.
     */
    .post('/schema', requireWorkspace(c), async (ctx) => {
      const p = ctx.get('workspace')
      const body = await readJson<{ sql?: unknown; params?: unknown }>(ctx.req.raw, 'body must be JSON: {"sql": "CREATE TABLE ..."}')
      if (typeof body.sql !== 'string' || !body.sql.trim()) return json({ error: 'send {"sql": "<one DDL statement>"}' }, 400)
      const params = Array.isArray(body.params) ? body.params : []
      try {
        assertOwner(ctx.get('caller'))
        if (data.kindOf(body.sql, params) !== 'ddl') return json({ error: 'only schema changes here; use POST /sql for rows' }, 400)
        const r = await data.query(p, body.sql, params, 'owner')
        await projects.log(p.id, 'user', { message: '[api] ' + body.sql.slice(0, 500), bookmark: r.bookmark })
        const fresh = await projects.get(p.id)
        return json({ applied: true, bookmark: r.bookmark, ir: fresh.ir, ddl: fresh.ddl })
      } catch (err) {
        return failed(err)
      }
    })

    // ── Signing in to a members-only app ──
    // The app sends a username and password and gets a session token with the member's role.
    // No workspace token is needed to try: that is the point of a build that carries none.
    .post('/auth/login', async (ctx) => {
      const projectId = ctx.req.param('workspaceId') ?? ''
      // Each attempt costs a password hash; count it as five ordinary requests.
      if (!limits.allowRequest(projectId, 5)) return json({ error: 'Too many attempts. Wait a minute and try again.' }, 429)
      try {
        const body = await readJson<{ username?: unknown; password?: unknown }>(ctx.req.raw, 'body must be JSON: {"username": "...", "password": "..."}')
        if (!(await projects.find(projectId))) throw new Unauthorized('Wrong username or password')
        const s = await members.signIn(projectId, body.username, body.password)
        return json({ token: s.token, expiresAt: s.expiresAt, member: s.member })
      } catch (err) {
        return failed(err)
      }
    })
    .get('/auth/me', requireWorkspace(c), async (ctx) => {
      const caller = ctx.get('caller')
      return json({ member: caller.kind === 'member' ? caller.member : null, access: await members.access(ctx.get('workspace').id) })
    })
    .post('/auth/logout', requireWorkspace(c), async (ctx) => {
      const caller = ctx.get('caller')
      if (caller.kind === 'member') await members.signOut(caller.token)
      return json({ ok: true })
    })
    .post('/auth/password', requireWorkspace(c), async (ctx) => {
      const caller = ctx.get('caller')
      try {
        if (caller.kind !== 'member') return json({ error: 'only a signed-in member has a password here' }, 400)
        const body = await readJson<{ current?: unknown; next?: unknown }>(ctx.req.raw, 'body must be JSON: {"current": "...", "next": "..."}')
        await members.changeOwnPassword(ctx.get('workspace').id, caller.member, caller.token, body.current, body.next)
        return json({ ok: true })
      } catch (err) {
        return failed(err)
      }
    })

    // ── Members, for the owner and for admins inside the app ──
    .get('/members', requireWorkspace(c), async (ctx) => {
      try {
        assertCanManageMembers(ctx.get('caller'))
        return json({ members: await members.list(ctx.get('workspace').id) })
      } catch (err) {
        return failed(err)
      }
    })
    .post('/members', requireWorkspace(c), async (ctx) => {
      try {
        assertCanManageMembers(ctx.get('caller'))
        const body = await readJson<Record<string, unknown>>(ctx.req.raw, 'body must be JSON: {"username", "password", "role", "name"}')
        return json({ member: await members.create(ctx.get('workspace'), body) }, 201)
      } catch (err) {
        return failed(err)
      }
    })
    .patch('/members/:memberId', requireWorkspace(c), async (ctx) => {
      try {
        const caller = ctx.get('caller')
        assertCanManageMembers(caller)
        const body = await readJson<Record<string, unknown>>(ctx.req.raw, 'body must be JSON: {"name"?, "role"?, "password"?}')
        const by = caller.kind === 'member' ? caller.member : undefined
        return json({ member: await members.update(ctx.get('workspace').id, ctx.req.param('memberId'), body, by) })
      } catch (err) {
        return failed(err)
      }
    })
    .delete('/members/:memberId', requireWorkspace(c), async (ctx) => {
      try {
        const caller = ctx.get('caller')
        assertCanManageMembers(caller)
        await members.remove(ctx.get('workspace').id, ctx.req.param('memberId'), caller.kind === 'member' ? caller.member : undefined)
        return json({ ok: true })
      } catch (err) {
        return failed(err)
      }
    })
}
