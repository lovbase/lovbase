import { Hono } from 'hono'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { Container } from '../../di'
import { readJson, reply, type HttpEnv } from '../../http/kit'
import { Unauthorized } from '../../common/errors'
import { ConfigService } from '../../config/config.service'
import { LimitsService } from './limits.service'

const Input = z.object({
  appId: z.string(),
  category: z.enum(['build', 'published']),
  phase: z.enum(['reserve', 'commit', 'abort']),
  bytes: z.number().int().nonnegative().optional(),
  reservation: z.string().optional(),
})

/** Storage accounting for the sandbox Worker, authenticated by the shared internal token. */
export function storageQuotaRoutes(c: Container) {
  const cfg = c.get(ConfigService), limits = c.get(LimitsService)
  return new Hono<HttpEnv>().post('/', async (ctx) => {
    const received = Buffer.from(ctx.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? ''),
      expected = Buffer.from(cfg.env.SANDBOX_INTERNAL_TOKEN)
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Unauthorized()
    const d = Input.parse(await readJson(ctx.req.raw, 'Invalid storage request'))
    return reply(ctx, await limits.sandboxQuota(d))
  })
}
