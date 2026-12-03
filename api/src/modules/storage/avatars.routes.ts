import { Hono } from 'hono'
import type { Container } from '../../di'
import { requireSession, type HttpEnv } from '../../http/kit'
import { AvatarsService, MAX_AVATAR_BYTES } from './avatars.service'

/**
 * Uploading and clearing your own avatar.
 *
 * The body is the image itself rather than a multipart form: there is exactly one file, the
 * browser can send a File as a body directly, and multipart would mean a parser in the request
 * path for no gain. The route never takes a user id — it is always the caller's own picture, so
 * there is no id to get wrong.
 */
export function avatarsRoutes(c: Container) {
  const avatars = c.get(AvatarsService)
  return new Hono<HttpEnv>()
    .use(requireSession(c))
    .post('/', async (ctx) => {
      const { user } = ctx.get('user')
      // Refuse on the declared length before reading, so an oversized body is not pulled into memory
      // just to be rejected. The check after the read is the one that counts — the header can lie.
      if (Number(ctx.req.header('content-length') ?? 0) > MAX_AVATAR_BYTES)
        return ctx.json({ error: 'Avatars must be 2MB or smaller' }, 413)
      const body = new Uint8Array(await ctx.req.arrayBuffer())
      try {
        return ctx.json({ url: await avatars.set(user.id, body, ctx.req.header('content-type') ?? '') })
      } catch (e) {
        return ctx.json({ error: e instanceof Error ? e.message : 'Upload failed' }, 400)
      }
    })
    .delete('/', async (ctx) => {
      await avatars.clear(ctx.get('user').user.id)
      return ctx.json({ url: null })
    })
}
