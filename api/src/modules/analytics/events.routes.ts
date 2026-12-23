import { Hono } from 'hono'
import type { Container } from '../../di'
import type { HttpEnv } from '../../http/kit'
import { eventCors } from '../../common/cors'
import { ProjectsService } from '../projects/projects.service'
import { AnalyticsService, type EventIn } from './analytics.service'

/** Public beacon for generated apps. No token: it only ever appends anonymous events for a known app. */
export function analyticsEventsRoutes(c: Container) {
  const projects = c.get(ProjectsService), analytics = c.get(AnalyticsService)
  return new Hono<HttpEnv>()
    .options('/', (ctx) => new Response(null, { status: 204, headers: eventCors(ctx.req.raw) }))
    .post('/', async (ctx) => {
      const req = ctx.req.raw, headers = eventCors(req)
      const project = await projects.find(ctx.req.param('workspaceId') ?? '')
      if (!project) return new Response('unknown app', { status: 404, headers })

      let body: { events?: unknown }
      try { body = JSON.parse(await req.text()) } catch { return new Response('bad json', { status: 400, headers }) }

      const raw = Array.isArray(body.events) ? body.events.slice(0, 50) : []
      const events: EventIn[] = raw
        .filter((e: any) => e && (e.type === 'pageview' || e.type === 'leave') && typeof e.path === 'string')
        .map((e: any) => ({
          type: e.type,
          path: e.path,
          referrer: typeof e.referrer === 'string' ? hostOf(e.referrer, req) : null,
          duration_ms: typeof e.duration_ms === 'number' ? Math.min(Math.max(0, Math.round(e.duration_ms)), 6 * 3600_000) : null,
        }))

      const ua = req.headers.get('user-agent') ?? ''
      const country = req.headers.get('cf-ipcountry')
      await analytics.insert(project.id, await visitorId(req, project.id), country === 'XX' ? null : country, deviceOf(ua), events)
      return new Response(null, { status: 204, headers })
    })
}

/** Daily-rotating hash of ip + ua + app: counts unique people for a day without storing who they are. */
async function visitorId(req: Request, projectId: string) {
  const ip = req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? 'local'
  const ua = req.headers.get('user-agent') ?? ''
  const day = new Date().toISOString().slice(0, 10)
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ip}|${ua}|${projectId}|${day}`))
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function deviceOf(ua: string) {
  if (/ipad|tablet/i.test(ua)) return 'Tablet'
  if (/mobile|iphone|android/i.test(ua)) return 'Mobile'
  return 'Desktop'
}

/** Referrer → its host, dropping self-referrals (SPA navigation). */
function hostOf(ref: string, req: Request): string | null {
  try {
    const h = new URL(ref).host
    const origin = req.headers.get('origin')
    if (origin && new URL(origin).host === h) return null
    return h
  } catch { return null }
}
