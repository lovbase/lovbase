import { Hono } from 'hono'
import type { Container } from '../../di'
import type { Ctx, HttpEnv } from '../../http/kit'
import { AccessService } from '../auth/access.service'
import { StorageService } from './storage.service'
import { keyFor, FILES_PREFIX } from './attachments.service'
import { parseKey } from './keys'

const keyOf = (ctx: Ctx) => keyFor(FILES_PREFIX + new URL(ctx.req.url).pathname.replace(/^\/?api\/files\//, ''))

/**
 * Serving an attachment back to the browser.
 *
 * The bucket is private and stays private: a presigned URL would leak past the moment the viewer
 * loses access, and a public bucket would mean anyone holding a key could read anyone's uploads.
 * So reads come through here, where the same project check that guards the rest of the project
 * applies. The key carries the project id, which is what makes that check possible.
 */
export function filesRoutes(c: Container) {
  const access = c.get(AccessService), storage = c.get(StorageService)

  async function send(key: string, { shared = false } = {}) {
    const got = await storage.get(key)
    // Never let a miss be cached. A cover is written after its app is published, so the first
    // request for one can legitimately arrive before it exists — and a CDN that remembers that
    // 404 for its default four hours hides the picture long after it is there.
    if (!got) return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    return new Response(new Uint8Array(got.bytes), { headers: {
      'content-type': got.contentType,
      'content-length': String(got.bytes.byteLength),
      // Every URL here is immutable: keys are uuids, and a cover's stable key is versioned by the
      // caller. What differs is who may keep a copy. Anything under `public/` is served without an
      // access check, so the CDN can hold it and most requests never reach this process at all.
      // A chat attachment is behind a project check and stays `private`.
      'cache-control': `${shared ? 'public' : 'private'}, max-age=31536000, immutable`,
      // Uploaded content served from our own origin: never let a browser sniff it into HTML.
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline',
    } })
  }

  /** A chat attachment. Both key shapes land here; the project id comes from the key, not the URL. */
  const attachment = async (ctx: Ctx) => {
    const key = keyOf(ctx)
    const parsed = key ? parseKey(key) : null
    if (!key || parsed?.kind !== 'chat') return ctx.text('bad key', 400)
    // Re-derive the project from the key rather than trusting the route parameter: otherwise a
    // project id the caller may read could be paired with a crafted tail to fetch another one's
    // object.
    if (parsed.owner !== ctx.req.param('projectId')) return ctx.text('bad key', 400)
    try { await access.requireProject(ctx.req.raw.headers, parsed.owner) }
    catch { return ctx.text('not found', 404) } // not 403: do not confirm it exists
    return send(key)
  }

  /**
   * Avatars and covers. No access check, which is the whole reason the key says `public`: they
   * appear next to shared projects and on pages their owner is not signed in to. Keys are uuids
   * (covers are versioned by the caller), and nothing but an image is written under these prefixes.
   */
  const shared = (kind: 'avatar' | 'thumb' | 'template') => async (ctx: Ctx) => {
    const key = keyOf(ctx)
    const parsed = key ? parseKey(key) : null
    if (!key || parsed?.kind !== kind) return ctx.text('bad key', 400)
    return send(key, { shared: true })
  }

  return new Hono<HttpEnv>()
    .get('/private/chat/:projectId/*', attachment)
    .get('/projects/:projectId/*', attachment)
    .get('/public/avatar/:userId/*', shared('avatar'))
    .get('/public/thumb/:projectId/*', shared('thumb'))
    // A community template's uploaded cover. Public like a thumb; a new upload gets a new key.
    .get('/public/template/:templateId/*', shared('template'))
}
