import { Hono } from 'hono'
import { z } from 'zod'
import type { Container } from '../../di'
import { requireSession, type HttpEnv } from '../../http/kit'
import { McpService } from './mcp.service'

/** OAuth client side of connecting a user's MCP server. */
export function mcpClientRoutes(c: Container) {
  const mcp = c.get(McpService)
  return new Hono<HttpEnv>()
    .get('/client-metadata', (ctx) => {
      ctx.header('Cache-Control', 'public, max-age=300')
      return ctx.json(mcp.clientMetadataDocument)
    })
    .get('/callback', async (ctx, next) => {
      ctx.header('Cache-Control', 'no-store')
      ctx.header('Referrer-Policy', 'no-referrer')
      await next()
    }, requireSession(c), async (ctx) => {
      const input = z.object({ state: z.string().min(20).max(200), code: z.string().max(4096).optional(), error: z.string().max(200).optional() }).parse(ctx.req.query())
      return ctx.redirect(await mcp.completeOAuth(ctx.get('user'), input))
    })
}
