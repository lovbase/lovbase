import { Hono } from 'hono'
import { irToDDL } from '@lovbase/core/ddl'
import type { Container } from '../../di'
import { readJson, requireWorkspace, type HttpEnv } from '../../http/kit'
import { DATA_CORS } from '../../common/cors'
import { DomainError } from '../../common/errors'
import { LimitsService } from '../limits/limits.service'
import { LlmService } from '../llm/llm.service'
import { AccountsService } from '../accounts/accounts.service'
import { GenerateService } from '../modeling/generate.service'
import { ProposeService } from '../modeling/propose.service'
import { ProjectsService, schemaFor } from '../projects/projects.service'
import { RolesService } from '../roles/roles.service'
import { SqlService } from '../sql/sql.service'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...DATA_CORS } })

// ── The public data API for one workspace ──
// This is what generated apps and third-party agents talk to. Its safety boundary is Postgres
// permissions (see SqlService), not SQL parsing, and schema changes only ever happen through
// POST /schema — destructive ones stop and wait for the owner.
//
// Mounted at `/api/data/:workspaceId` and at `/w/:workspaceId`, the original path, kept working
// for apps generated before the rename.
export function dataRoutes(c: Container) {
  const projects = c.get(ProjectsService), accounts = c.get(AccountsService), roles = c.get(RolesService),
    sql = c.get(SqlService), limits = c.get(LimitsService), llm = c.get(LlmService),
    generate = c.get(GenerateService), propose = c.get(ProposeService)
  return new Hono<HttpEnv>()
    // No auth here on purpose: a browser never sends Authorization on a preflight.
    .options('/*', () => new Response(null, { status: 204, headers: DATA_CORS }))
    .get('/schema', requireWorkspace(c), (ctx) => {
      const p = ctx.get('workspace')
      const schema = schemaFor(p.id)
      return json({ workspace: p.id, schema, ir: p.ir, ddl: irToDDL(p.ir, schema), readOnly: !!p.read_only })
    })
    .post('/sql', requireWorkspace(c), async (ctx) => {
      const p = ctx.get('workspace')
      const body = await readJson<{ sql?: unknown; params?: unknown }>(ctx.req.raw, 'body must be JSON: {"sql": "...", "params": []}')
      if (typeof body.sql !== 'string') return json({ error: '"sql" must be a string' }, 400)
      const params = Array.isArray(body.params) ? body.params : []
      try {
        if (/^\s*(insert|update)/i.test(body.sql)) {
          const acct = await accounts.get(p.owner_id)
          await limits.assertWithinQuota(p.id, acct?.plan ?? 'free')
        }
        const role = await roles.ensureWorkspaceRole(p.id)
        return json(await sql.run(role, schemaFor(p.id), body.sql, params))
      } catch (err) {
        if (err instanceof DomainError) return json({ error: err.message }, err.status)
        throw err
      }
    })
    /**
     * Schema evolution for agents. Body: `{"ir": <full next IR>}` or `{"message": "<natural language>"}`.
     * Destructive changes are never applied here; they wait for the owner's confirmation in the builder.
     */
    .post('/schema', requireWorkspace(c), async (ctx) => {
      const p = ctx.get('workspace')
      const body = await readJson<{ ir?: unknown; message?: unknown }>(ctx.req.raw, 'body must be JSON: {"ir": {...}} or {"message": "..."}')
      try {
        let next
        if (body.ir !== undefined) {
          next = propose.parse(body.ir)
          await projects.log(p.id, 'user', { message: '[api] submitted a new IR' })
        } else if (typeof body.message === 'string' && body.message.trim()) {
          const cfg = await llm.configFor(p.owner_id)
          if (!cfg) return json({ error: 'workspace owner has no LLM configured; send {"ir": ...} instead' }, 409)
          await projects.log(p.id, 'user', { message: '[api] ' + body.message })
          next = await generate.toIR(cfg, p.ir, body.message, { meter: { userId: p.owner_id, projectId: p.id, runId: crypto.randomUUID() } })
        } else {
          return json({ error: 'send {"ir": {...}} or {"message": "..."}' }, 400)
        }
        const r = await propose.propose(p, next)
        return json({
          ...r,
          ir: r.applied ? next : p.ir,
          hint: r.needsConfirmation ? 'Destructive changes need the workspace owner to confirm them in Lovbase' : undefined,
        })
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400)
      }
    })
}
