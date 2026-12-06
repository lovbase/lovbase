import { Hono } from 'hono'
import type { Container } from '../../di'
import { readJson, requireWorkspace, type HttpEnv } from '../../http/kit'
import { DATA_CORS } from '../../common/cors'
import { DomainError } from '../../common/errors'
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
  const projects = c.get(ProjectsService), data = c.get(ProjectDataService)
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
        if (data.kindOf(body.sql, params) !== 'ddl') return json({ error: 'only schema changes here; use POST /sql for rows' }, 400)
        const r = await data.query(p, body.sql, params, 'owner')
        await projects.log(p.id, 'user', { message: '[api] ' + body.sql.slice(0, 500), bookmark: r.bookmark })
        const fresh = await projects.get(p.id)
        return json({ applied: true, bookmark: r.bookmark, ir: fresh.ir, ddl: fresh.ddl })
      } catch (err) {
        return failed(err)
      }
    })
}
