import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server'

// ── The server entry ──
// TanStack Start picks this file up as its server entry. It serves two hosts:
//
//   Cloudflare Worker (app/wrangler.jsonc)   `fetch(req, env)` with the Durable Object, Queue and
//     asset bindings in `env`, entered through worker.ts. The API answers first and hands everything
//     it does not own to Start (SSR and server functions); jobs run in Workflows (worker.ts),
//     reminders arrive through `queue`, maintenance through `scheduled`. Static files never reach here — Workers Static Assets serves them.
//   Node (`vite dev`)                        `fetch(req)` alone: the dev server mounts the API
//     itself (vite.config.ts) and calls this only for SSR.
//
// The API is imported lazily so the dev server, where `@lovbase/api` is external and already
// running, never instantiates a second copy.

const start = createStartHandler(defaultStreamHandler)

export type Env = Record<string, unknown> & { PlatformDb?: unknown }
type Ctx = { waitUntil(promise: Promise<unknown>): void }
type Message = { body: unknown; ack(): void; retry(): void }

const ssr = (req: Request) => start(req)

export async function api(env: Env) {
  const { useApi, workerApi } = await import('@lovbase/api')
  const app = await workerApi(env as never, ssr)
  // Server functions reach services in-process through this same instance.
  useApi(app)
  return app
}

export default {
  async fetch(req: Request, env?: Env, _ctx?: Ctx): Promise<Response> {
    if (!env?.PlatformDb) return start(req)
    // A hashed chunk from an earlier deployment: a plain 404, never an SSR page under a JS URL,
    // and never cached.
    if (new URL(req.url).pathname.startsWith('/assets/')) {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } })
    }
    return (await api(env)).fetch(req)
  },

  async queue(batch: { messages: readonly Message[] }, env: Env): Promise<void> {
    await (await api(env)).queue([...batch.messages])
  },

  async scheduled(controller: { scheduledTime: number }, env: Env, ctx: Ctx): Promise<void> {
    ctx.waitUntil(api(env).then((app) => app.scheduled(controller.scheduledTime)))
  },
}
