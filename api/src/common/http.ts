import type { Request, Response } from 'express'
import { Readable } from 'node:stream'

// The API is a fetch handler (Hono). On Node it sits behind Express, which still serves static
// assets and the MCP OAuth router; these helpers bridge the two in both directions.

/** Absolute URL of the request, honouring the proxy headers Railway and Cloudflare set. */
export function requestUrl(req: Request): URL {
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0] ?? req.protocol ?? 'http'
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0] ?? req.headers.host ?? 'localhost'
  return new URL(req.originalUrl, `${proto}://${host}`)
}

export function requestHeaders(req: Request): Headers {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const one of v) headers.append(k, one)
    else if (typeof v === 'string') headers.set(k, v)
  }
  return headers
}

/** Buffer the raw body. Bodies here are small (JSON payloads, webhooks), so this never streams. */
async function rawBody(req: Request): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

/**
 * The Express request as a fetch Request. With `res`, the request's `signal` aborts when the
 * client goes away before the response finished — the fetch-side equivalent of `res.on('close')`.
 */
export async function toFetchRequest(req: Request, res?: Response): Promise<Request_> {
  const method = req.method.toUpperCase()
  const body = method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(await rawBody(req))
  const abort = new AbortController()
  res?.once('close', () => { if (!res.writableFinished) abort.abort() })
  return new Request(requestUrl(req), { method, headers: requestHeaders(req), body, signal: abort.signal })
}
type Request_ = globalThis.Request

/** Write a fetch Response onto the Express response, preserving multiple Set-Cookie headers. */
export function sendFetchResponse(res: Response, out: globalThis.Response) {
  for (const [k, v] of out.headers) if (k.toLowerCase() !== 'set-cookie') res.setHeader(k, v)
  const cookies = out.headers.getSetCookie?.() ?? []
  if (cookies.length) res.setHeader('set-cookie', cookies)
  res.status(out.status)
  if (!out.body) return void res.end()
  // A queued chat is accepted before its first token. Let the composer acknowledge that
  // acceptance immediately instead of waiting for the model or a 15-second heartbeat.
  if (out.headers.get('content-type')?.startsWith('text/event-stream')) res.flushHeaders()
  const source = Readable.fromWeb(out.body as any)
  // Propagate a browser disconnect into the Web stream's cancel hook (Redis BLOCK reader).
  res.once('close', () => source.destroy())
  source.once('error', (err) => res.destroy(err))
  source.pipe(res)
}
