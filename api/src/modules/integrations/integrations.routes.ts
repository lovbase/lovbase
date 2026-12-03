import { Hono } from 'hono'
import { z } from 'zod'
import type { Container } from '../../di'
import { readJson, reply, requireSession, type HttpEnv } from '../../http/kit'
import { ConnectionsService } from './connections.service'
import { McpService } from './mcp.service'

export function integrationsRoutes(c: Container) {
  const connections = c.get(ConnectionsService), mcp = c.get(McpService)
  return new Hono<HttpEnv>()
    .use(requireSession(c))
    .get('/callback', async (ctx) => {
      const input = z.object({ state: z.string().min(20), connected_account_id: z.string().optional(), status: z.enum(['success', 'failed']) }).parse(ctx.req.query())
      const path = await connections.complete(ctx.get('user'), input.state, input.connected_account_id, input.status)
      ctx.header('Cache-Control', 'no-store')
      return ctx.redirect(path)
    })
    .get('/mcp/registries', async (ctx) => reply(ctx, await mcp.listRegistries(ctx.get('user'))))
    .post('/mcp/registries', async (ctx) =>
      reply(ctx, await mcp.createRegistry(ctx.get('user'), await readJson<{ url: string; displayName?: string; bearerToken?: string }>(ctx.req.raw, 'bad json'))))
    .post('/mcp/registries/:id/sync', async (ctx) => reply(ctx, await mcp.syncRegistry(ctx.get('user'), ctx.req.param('id'))))
    .post('/mcp/registries/:id/delete', async (ctx) => reply(ctx, await mcp.deleteRegistry(ctx.get('user'), ctx.req.param('id'))))
}
