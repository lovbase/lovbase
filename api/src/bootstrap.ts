import 'reflect-metadata'
import type express from 'express'
import { sendFetchResponse, toFetchRequest } from './common/http'
import { Container, type Token } from './di'
import { Logger } from './common/logger'
import { providePools } from './database/pool.provider'
import { provideAuth } from './modules/auth/auth.provider'
import { createHttp, type Fallback } from './http/app'
import { mountMcp } from './modules/mcp-server/router'
import { WEB_PROVIDERS } from './providers'

export type ApiOptions = {
  /** Mount the MCP server's Express router onto an app the caller owns (the web server does this). */
  express?: express.Express
  /** Where requests the API does not answer go — the web app's SSR handler. */
  fallback?: Fallback
  /** What to build at boot. The worker passes its own list. */
  providers?: Token[]
}

/** The running backend: its services, and its HTTP surface as a fetch handler. */
export type Api = {
  container: Container
  get<T>(token: Token<T>): T
  fetch(req: Request): Promise<Response>
  close(): Promise<void>
  /**
   * Express middleware: answers the API's paths and passes everything else on untouched, so the
   * request body is still there for whatever comes next (Vite, the SSR handler).
   */
  express(): express.RequestHandler
}

/** The paths the API owns. Everything else belongs to the web app. */
export const API_PATHS = /^\/(api|ingest|w)(\/|$)/

/** A container with the non-class providers registered. */
export function createContainer(): Container {
  const c = new Container()
  providePools(c)
  provideAuth(c)
  return c
}

export async function createApi(opts: ApiOptions = {}): Promise<Api> {
  const container = await createContainer().init(opts.providers ?? WEB_PROVIDERS)
  container.enableShutdownHooks()
  if (opts.express) mountMcp(opts.express, container)
  const http = createHttp(container, opts.fallback)
  new Logger('api').log('api ready')
  return {
    container,
    get: (token) => container.get(token),
    fetch: async (req) => http.fetch(req),
    close: () => container.close(),
    express: () => async (req, res, next) => {
      if (!API_PATHS.test(req.path)) return next()
      try { sendFetchResponse(res, await http.fetch(await toFetchRequest(req, res))) } catch (err) { next(err) }
    },
  }
}
