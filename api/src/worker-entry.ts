import 'reflect-metadata'
import { Container } from './di'
import { Logger } from './common/logger'
import { bindingBackend, providePools } from './database/pool.provider'
import { provideAuth } from './modules/auth/auth.provider'
import { createHttp, type Fallback } from './http/app'
import { WEB_PROVIDERS } from './providers'
import { CLOUDFLARE, type CloudflareBindings } from './runtime/cloudflare'
import { WorkerRuntimeService, type JobMessage } from './modules/jobs/worker-runtime.service'
import type { Api } from './bootstrap'

// ── Lovbase as a Cloudflare Worker ──
// The web app's Worker (app/src/server.ts) calls this with its `env`. One container per isolate,
// built on first use: the platform database and every project's are Durable Objects bound in
// `env`; jobs arrive as Queue messages; maintenance runs on Cron Triggers. Configuration comes
// from `process.env`, which the `nodejs_compat_populate_process_env` flag fills from vars and
// secrets.

export type WorkerEnv = CloudflareBindings & Record<string, unknown>
export type WorkerApi = Api & {
  queue(messages: { body: unknown; ack(): void; retry(): void }[]): Promise<void>
  scheduled(cron: string): Promise<void>
}

let built: Promise<WorkerApi> | null = null

export function workerApi(env: WorkerEnv, fallback?: Fallback): Promise<WorkerApi> {
  built ??= build(env, fallback).catch((err) => { built = null; throw err })
  return built
}

async function build(env: WorkerEnv, fallback?: Fallback): Promise<WorkerApi> {
  if (!env.PlatformDb) throw new Error('PlatformDb binding missing')
  const c = new Container()
  c.provide(CLOUDFLARE, () => env)
  providePools(c, bindingBackend(env.PlatformDb))
  provideAuth(c)
  const container = await c.init(WEB_PROVIDERS)
  const http = createHttp(container, fallback)
  const runtime = container.get(WorkerRuntimeService)
  new Logger('api').log('worker api ready')
  return {
    container,
    get: (token) => container.get(token),
    fetch: (req) => Promise.resolve(http.fetch(req)),
    close: () => container.close(),
    express: () => { throw new Error('no Express in a Worker') },
    async queue(messages) {
      // Each message is its own job; they run side by side within the batch.
      await Promise.all(messages.map(async (m) => {
        await runtime.handle(m.body as JobMessage)
        m.ack()
      }))
    },
    scheduled: (cron) => runtime.tick(cron),
  }
}
