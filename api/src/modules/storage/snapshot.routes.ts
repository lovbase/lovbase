import { Hono } from 'hono'
import { snapshotHost } from '@lovbase/sandbox/snapshot-auth'
import type { Container } from '../../di'
import type { Ctx, HttpEnv } from '../../http/kit'
import { ConfigService } from '../../config/config.service'
import { AccessService } from '../auth/access.service'
import { AppsService } from '../apps/apps.service'

/**
 * The last built copy of an app, served so that opening an old project needs no container.
 *
 * The sandbox keeps a built copy in object storage after every build; this checks project access
 * and redirects to a short-lived, per-app preview URL on a separate origin. Application bytes never
 * pass through the authenticated platform origin.
 */
export function snapshotRoutes(c: Container) {
  const access = c.get(AccessService), apps = c.get(AppsService), cfg = c.get(ConfigService)
  // Both shapes: the document is asked for as `/api/snap/<id>/`, with nothing after the slash for
  // a wildcard to match, and its assets as `/api/snap/<id>/assets/…`.
  const file = async (ctx: Ctx) => {
    if (!cfg.snapshotsConfigured) return ctx.text('not found', 404)
    const appId = ctx.req.param('appId') ?? ''
    if (!/^[a-z0-9]{1,40}$/.test(appId)) return ctx.text('bad app', 400)

    const app = await apps.findById(appId)
    if (!app) return ctx.text('not found', 404)
    // 404 rather than 403 throughout: whether an app exists is itself not public.
    try { await access.requireProject(ctx.req.raw.headers, app.project_id) }
    catch { return ctx.text('not found', 404) }

    const url = new URL(ctx.req.url)
    const rel = safeRel(url.pathname.slice(`/api/snap/${appId}`.length))
    if (rel === null) return ctx.text('bad path', 400)

    // Never execute application/imported HTML on the platform's authenticated origin.
    // Keep the build's existing /api/snap/<id>/ base on the isolated host too.
    if (!cfg.env.SANDBOX_INTERNAL_TOKEN) return ctx.text('Snapshot signing is not configured', 503)
    const label = await snapshotHost(appId, cfg.env.SANDBOX_INTERNAL_TOKEN)
    const target = new URL(`/api/snap/${appId}/${rel}`, cfg.appUrl(label))
    target.search = url.search
    if (target.origin === new URL(cfg.env.BETTER_AUTH_URL).origin) return ctx.text('Separate preview origin required', 503)
    ctx.header('Cache-Control', 'no-store')
    ctx.header('Referrer-Policy', 'no-referrer')
    return ctx.redirect(target.href, 302)
  }
  return new Hono<HttpEnv>().get('/:appId', file).get('/:appId/*', file)
}

/** Relative paths only, no traversal; an empty tail is the document. */
function safeRel(tail: string): string | null {
  let rel: string
  try { rel = decodeURIComponent(tail).replace(/^\/+/, '') } catch { return null }
  if (rel.includes('..') || rel.includes('\0')) return null
  return rel || 'index.html'
}
