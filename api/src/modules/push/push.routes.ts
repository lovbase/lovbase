import { Hono } from 'hono'
import type { Container } from '../../di'
import { readJson, reply, requireSession, type HttpEnv } from '../../http/kit'
import { PushService, type PushSubscriptionInput } from './push.service'

export function pushRoutes(c: Container) {
  const push = c.get(PushService)
  return new Hono<HttpEnv>()
    .use(requireSession(c))
    .get('/config', (ctx) => reply(ctx, { publicKey: push.publicKey, enabled: !!push.publicKey }))
    .post('/subscription', async (ctx) =>
      reply(ctx, await push.save(ctx.get('user'), await readJson<PushSubscriptionInput>(ctx.req.raw, 'bad push subscription'))))
    .delete('/subscription', async (ctx) => {
      const body = await readJson<{ endpoint?: string }>(ctx.req.raw, 'bad push subscription')
      return reply(ctx, await push.remove(ctx.get('user'), body?.endpoint ?? ''))
    })
}
