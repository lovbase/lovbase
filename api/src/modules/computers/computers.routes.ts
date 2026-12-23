import { Hono } from 'hono'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { Container } from '../../di'
import { BadJson, bearer, readJson, type HttpEnv } from '../../http/kit'
import type { LocalTools } from '../agent/agent.service'
import { ComputersService } from './computers.service'
import { turnEvent } from './turn-events'

const BODY_LIMIT = 4 * 1024 * 1024
const pairInput = z.object({ code: z.string().min(1).max(100), name: z.string().trim().min(1).max(80), agent: z.string().trim().min(1).max(80) })
const reportInput = z.object({ seq: z.number().int().nonnegative(), events: z.array(turnEvent).max(2000) })

async function input<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (Number(req.headers.get('content-length') ?? 0) > BODY_LIMIT) throw new BadJson('Request is too large')
  const parsed = schema.safeParse(await readJson<unknown>(req, 'Invalid JSON'))
  if (!parsed.success) throw new BadJson('Invalid request')
  return parsed.data
}

/** The chat's tools as an MCP server: one request, one answer, nothing kept between them. */
function toolServer(tools: LocalTools) {
  const server = new Server({ name: 'lovbase', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, tool]) => ({
      name, description: tool.description, inputSchema: z.toJSONSchema(tool.inputSchema, { io: 'input' }) as { type: 'object' },
      // Agents run read-only tools side by side and the rest one at a time, which is what edits need.
      annotations: { readOnlyHint: tool.readOnly },
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const text = (value: unknown, isError = false) => ({ isError, content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value ?? null) }] })
    const tool = Object.hasOwn(tools, params.name) ? tools[params.name] : undefined
    if (!tool) return text(`Unknown tool ${params.name}`, true)
    const args = tool.inputSchema.safeParse(params.arguments ?? {})
    if (!args.success) return text(z.prettifyError(args.error), true)
    try { return text(await tool.execute(args.data)) }
    catch (error) { return text(error instanceof Error ? error.message : 'The tool failed', true) }
  })
  return server
}

/**
 * What a connected computer talks to. `/pair` takes a one-time code; `/hello`, `/next` and `/runs`
 * take the computer's own token; `/mcp` takes a token that is good for one run and nothing else.
 */
export function computersRoutes(c: Container) {
  const computers = c.get(ComputersService)
  return new Hono<HttpEnv>()
    .post('/pair', async (ctx) => {
      const { code, name, agent } = await input(ctx.req.raw, pairInput)
      return ctx.json(await computers.pair(code, name, agent, bearer(ctx.req.raw)), 201)
    })
    .post('/hello', async (ctx) => {
      const { id, name } = await computers.authenticate(bearer(ctx.req.raw))
      return ctx.json({ id, name })
    })
    .post('/next', async (ctx) => {
      const computer = await computers.authenticate(bearer(ctx.req.raw))
      const run = await computers.next(computer, ctx.req.raw.signal)
      return run ? ctx.json(run) : ctx.body(null, 204)
    })
    .post('/runs/:runId/events', async (ctx) => {
      const computer = await computers.authenticate(bearer(ctx.req.raw))
      const { seq, events } = await input(ctx.req.raw, reportInput)
      return ctx.json(await computers.report(computer, ctx.req.param('runId'), seq, events))
    })
    .all('/mcp', async (ctx) => {
      const tools = await computers.toolsFor(bearer(ctx.req.raw))
      if (ctx.req.method !== 'POST') return ctx.json({ error: 'Use stateless Streamable HTTP POST requests' }, 405, { Allow: 'POST' })
      const server = toolServer(tools)
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: BODY_LIMIT })
      try {
        await server.connect(transport)
        return await transport.handleRequest(ctx.req.raw)
      } finally { await transport.close(); await server.close() }
    })
}
