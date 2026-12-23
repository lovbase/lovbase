import { Hono } from 'hono'
import type { Container } from '../../di'
import { bearer, type Ctx, type HttpEnv } from '../../http/kit'
import { LlmService } from '../llm/llm.service'
import { GenerationService } from './generation.service'
import { usageObserver } from './model-usage'
import { isOutOfCredits } from '../credits/credits.service'

/** Only a server-issued active run can use the coding-model relay. */
export function llmRelayRoutes(c: Container) {
  const generation = c.get(GenerationService), llm = c.get(LlmService)
  const relay = async (ctx: Ctx) => {
    const req = ctx.req.raw
    const token = bearer(req)
    const run = token ? await generation.authorize(token) : null
    if (!run) return ctx.json({ error: { message: 'Active generation authorization required' } }, 401)
    const tail = new URL(req.url).pathname.replace(/^\/api\/llm\/v1\/?/, '')
    if (req.method !== 'POST' || tail !== 'chat/completions') return ctx.body(null, 404)
    const cfg = await llm.configFor({ userId: run.user_id, workspaceId: run.workspace_id }, run.tier)
    if (!cfg || cfg.model !== run.model || (cfg.source === 'user') !== run.byok)
      return ctx.json({ error: { message: 'Model entitlement changed; start a new generation' } }, 409)
    let body: any
    try { body = JSON.parse(await req.text()) }
    catch { return ctx.json({ error: { message: 'Invalid JSON' } }, 400) }
    body.model = run.model
    if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true }
    let id: string
    try { id = await generation.beginRequest(run) }
    catch (error) {
      if (isOutOfCredits(error)) return ctx.json({ error: { code: 'out_of_credits', message: 'out_of_credits' } }, 402)
      throw error
    }
    // The caller hanging up cancels the upstream request too.
    let measured = false
    req.signal.addEventListener('abort', () => { if (!measured) { measured = true; void generation.observe(id, run, null) } }, { once: true })
    try {
      const upstream = await fetch(`${cfg.baseURL.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: req.signal,
      })
      if (!upstream.ok || !upstream.body) {
        measured = true
        await generation.observe(id, run, null)
        return upstream
      }
      const stream = upstream.body.pipeThrough(usageObserver(upstream.headers.get('content-type') ?? '', async (usage) => {
        measured = true
        await generation.observe(id, run, usage)
      }))
      const headers = new Headers(upstream.headers)
      headers.delete('content-length'); headers.delete('content-encoding')
      return new Response(stream, { status: upstream.status, headers })
    } catch {
      if (!measured) { measured = true; await generation.observe(id, run, null) }
      return ctx.json({ error: { message: 'Model request failed' } }, 502)
    }
  }
  return new Hono<HttpEnv>().all('/v1', relay).all('/v1/*', relay)
}
