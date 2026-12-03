import { Hono } from 'hono'
import type { Container } from '../../di'
import type { HttpEnv } from '../../http/kit'
import { BETTER_AUTH, type BetterAuth } from './auth.provider'

/** Better Auth ships its own fetch-style router; this hands the whole subtree to it. */
export function authRoutes(c: Container) {
  const auth = c.get<BetterAuth>(BETTER_AUTH)
  return new Hono<HttpEnv>().all('/*', (ctx) => auth.handler(ctx.req.raw))
}
