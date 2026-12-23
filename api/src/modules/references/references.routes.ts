import { Hono } from 'hono'
import type { ZodType } from 'zod'
import type { Container } from '../../di'
import { bearer, reply, type HttpEnv } from '../../http/kit'
import { DomainError, TooManyRequests, Unauthorized } from '../../common/errors'
import { GenerationService } from '../agent/generation.service'
import { LimitsService } from '../limits/limits.service'
import { ReferencesService } from './references.service'
import { copyReferenceInput, fetchReferenceInput, readReferenceInput } from './reference-tools'
import { referenceSummary } from './reference-fetch'

const MAX_BODY = 1024 * 1024

/** No workspace API token or browser session can access this run-scoped Boris bridge. */
export function referencesRoutes(c: Container) {
  const generation = c.get(GenerationService), references = c.get(ReferencesService), limits = c.get(LimitsService)

  async function context(req: Request) {
    const token = bearer(req)
    const run = token ? await generation.authorize(token) : null
    if (!run) throw new Unauthorized('Active generation authorization required')
    if (!limits.allowRequest(`references:${run.user_id}`)) throw new TooManyRequests('Too many reference requests')
    return run
  }

  async function input<T>(req: Request, schema: ZodType<T>): Promise<T> {
    // These are selectors and URLs, never source file payloads.
    const bytes = new Uint8Array(await req.arrayBuffer())
    if (bytes.byteLength > MAX_BODY) throw new DomainError('Reference request is too large')
    let body: unknown
    try { body = JSON.parse(new TextDecoder().decode(bytes)) }
    catch { throw new DomainError('Invalid reference request JSON') }
    const result = schema.safeParse(body)
    if (!result.success) throw new DomainError(`Invalid reference request: ${result.error.issues[0]?.message ?? 'Invalid input'}`)
    return result.data
  }

  return new Hono<HttpEnv>()
    .post('/fetch', async (ctx) => {
      const run = await context(ctx.req.raw)
      await limits.assertAccount(run.workspace_id)
      const { url } = await input(ctx.req.raw, fetchReferenceInput)
      return reply(ctx, referenceSummary(await references.fetch(run.project_id, url)))
    })
    .post('/read', async (ctx) => {
      const run = await context(ctx.req.raw)
      const { id, path, offset, limit } = await input(ctx.req.raw, readReferenceInput)
      return reply(ctx, await references.read(run.project_id, id, path, offset, limit))
    })
    .post('/copy', async (ctx) => {
      const run = await context(ctx.req.raw)
      await limits.assertAccount(run.workspace_id)
      const { id, paths, destination } = await input(ctx.req.raw, copyReferenceInput)
      // The trusted extension writes these locally, inside the caller's existing sandbox lease.
      // No HTTP process may acquire/override the worker's active lease to perform this copy.
      return reply(ctx, { files: await references.prepareCopy(run.project_id, id, paths, destination) })
    })
}
