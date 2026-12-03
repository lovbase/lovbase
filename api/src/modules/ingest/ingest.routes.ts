import { Hono } from 'hono'
import type { Container } from '../../di'
import type { HttpEnv } from '../../http/kit'
import { ConfigService } from '../../config/config.service'

// Analytics reverse proxy. Requests go to our own origin and are forwarded to PostHog, so the
// calls are first-party and content blockers — which cut a meaningful share of analytics — do not
// drop them. Two upstreams, as PostHog splits them: the ingestion API and the static bundle host.

/** Headers that must never travel to a third party or leak their cookies back onto our domain. */
const STRIP_REQUEST = new Set(['cookie', 'authorization', 'host', 'x-forwarded-host', 'x-forwarded-proto', 'cdn-loop'])
// Cloudflare adds `cf-*` headers in front of us. PostHog's asset host is also on Cloudflare, and a
// forwarded `cf-connecting-ip` makes it answer 403 (error 1000), so session replay never loaded.
const STRIP_REQUEST_PREFIX = 'cf-'
const STRIP_RESPONSE = ['set-cookie', 'strict-transport-security']

export function ingestRoutes(c: Container) {
  const cfg = c.get(ConfigService)
  return new Hono<HttpEnv>().all('/*', async (ctx) => {
    const req = ctx.req.raw
    const url = new URL(req.url)
    const splat = url.pathname.replace(/^\/ingest\/?/, '')
    // `/ingest/static/...` is the library bundle; everything else is ingestion.
    const upstream = splat.startsWith('static/') ? cfg.env.POSTHOG_ASSET_HOST : cfg.env.POSTHOG_API_HOST
    const target = new URL(`https://${upstream}/${splat}${url.search}`)

    const headers = new Headers()
    for (const [k, v] of req.headers) {
      const key = k.toLowerCase()
      if (STRIP_REQUEST.has(key) || key.startsWith(STRIP_REQUEST_PREFIX)) continue
      headers.set(k, v)
    }
    headers.set('host', upstream)

    const upstreamRes = await fetch(target, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
      duplex: 'half',
      redirect: 'follow',
    } as RequestInit)

    const out = new Headers(upstreamRes.headers)
    for (const h of STRIP_RESPONSE) out.delete(h)
    return new Response(upstreamRes.body, { status: upstreamRes.status, headers: out })
  })
}
