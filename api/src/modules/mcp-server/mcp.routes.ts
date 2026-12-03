import { Hono, type Context } from 'hono'
import * as z from 'zod/v4'
import { OAuthClientMetadataSchema, OAuthTokenRevocationRequestSchema, type OAuthClientInformationFull,
  type OAuthMetadata, type OAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/shared/auth.js'
import { InsufficientScopeError, InvalidClientError, InvalidClientMetadataError, InvalidGrantError, InvalidRequestError,
  InvalidTokenError, MethodNotAllowedError, OAuthError, ServerError, TooManyRequestsError, UnsupportedGrantTypeError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { Container } from '../../di'
import type { HttpEnv } from '../../http/kit'
import { Logger } from '../../common/logger'
import { ConfigService } from '../../config/config.service'
import { McpOAuthService, MCP_SCOPE } from './oauth.service'
import { McpToolsService } from './tools.service'

// ── The MCP server's HTTP surface, fetch-native ──
// A port of what `mcpAuthRouter` + `requireBearerAuth` + `StreamableHTTPServerTransport` from
// @modelcontextprotocol/sdk did on Express, so it runs in a Worker as well as on Node. The SDK's
// handlers import Express at module load, so their logic is reproduced here (validation, error
// shapes, status codes, CORS, method checks, PKCE); its zod schemas, error classes and the
// Web-standard transport are reused as they are.
//
// Paths: the OAuth endpoints live at the root (`/authorize`, `/token`, `/register`, `/revoke`,
// `/.well-known/oauth-*`) and the protocol at `/mcp` exactly — `/mcp/authorize` is the web app's
// consent page and falls through to it.

const log = new Logger('mcp')
const BODY_LIMIT = 100 * 1024 // body-parser's default, which the SDK's handlers used
const MCP_BODY_LIMIT = 1024 * 1024
const RATE_WINDOW_MS = 60_000

/** One response under construction: headers set along the way survive whichever branch answers. */
class Reply {
  readonly headers = new Headers()
  json(status: number, body: unknown) {
    this.headers.set('Content-Type', 'application/json; charset=utf-8')
    return new Response(JSON.stringify(body), { status, headers: this.headers })
  }
  empty(status: number) { return new Response(null, { status, headers: this.headers }) }
  redirect(location: string) {
    this.headers.set('Location', location)
    return new Response(null, { status: 302, headers: this.headers })
  }
  /** An OAuth error as the SDK's handlers send it: 500 for server errors, 400 for the rest. */
  error(err: unknown) {
    if (!(err instanceof OAuthError)) log.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
    const e = err instanceof OAuthError ? err : new ServerError('Internal Server Error')
    return this.json(e instanceof ServerError ? 500 : 400, e.toResponseObject())
  }
}

// ── Middleware equivalents ──

/** `cors()` with its defaults: any origin; preflight answered here with 204. */
function anyOrigin(req: Request, r: Reply): Response | undefined {
  r.headers.set('Access-Control-Allow-Origin', '*')
  if (req.method !== 'OPTIONS') return
  r.headers.set('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE')
  r.headers.append('Vary', 'Access-Control-Request-Headers')
  const requested = req.headers.get('access-control-request-headers')
  if (requested) r.headers.set('Access-Control-Allow-Headers', requested)
  r.headers.set('Content-Length', '0')
  return r.empty(204)
}

/** The SDK's `allowedMethods`. */
function allowed(req: Request, r: Reply, methods: string[]): Response | undefined {
  if (methods.includes(req.method)) return
  r.headers.set('Allow', methods.join(', '))
  return r.json(405, new MethodNotAllowedError(`The method ${req.method} is not allowed for this endpoint`).toResponseObject())
}

/**
 * A fixed-window request counter, `express-rate-limit`'s in-memory store and draft-6 headers.
 * Counts live in memory: per process on Node, and per isolate in a Worker, where each isolate
 * counts on its own — so across a deployment the cap is a floor, not an exact limit.
 */
function rateLimiter(limit: number, message: string) {
  const windows = new Map<string, { count: number; reset: number }>()
  return (key: string, r: Reply): Response | undefined => {
    const now = Date.now()
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.reset <= now) windows.delete(k)
    let w = windows.get(key)
    if (!w || w.reset <= now) windows.set(key, w = { count: 0, reset: now + RATE_WINDOW_MS })
    w.count++
    const reset = String(Math.max(0, Math.ceil((w.reset - now) / 1000)))
    r.headers.set('RateLimit-Policy', `${limit};w=${RATE_WINDOW_MS / 1000}`)
    r.headers.set('RateLimit-Limit', String(limit))
    r.headers.set('RateLimit-Remaining', String(Math.max(0, limit - w.count)))
    r.headers.set('RateLimit-Reset', reset)
    if (w.count <= limit) return
    r.headers.set('Retry-After', reset)
    return r.json(429, new TooManyRequestsError(message).toResponseObject())
  }
}

/**
 * Who to rate-limit: the socket peer when the host exposes one (Node through the Express bridge,
 * Bun), which a client cannot forge; otherwise `cf-connecting-ip`, which Cloudflare sets on every
 * request a Worker receives. Behind a gateway the peer is the gateway — a shared cap, as before.
 */
function peer(c: Context): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } }; requestIP?: (req: Request) => { address: string } | null } | undefined
  return env?.incoming?.socket?.remoteAddress ?? env?.requestIP?.(c.req.raw)?.address ?? c.req.header('cf-connecting-ip') ?? 'unknown'
}

class PayloadTooLarge extends Error {}

const mediaType = (req: Request) => (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()

async function text(req: Request, limit: number) {
  if (Number(req.headers.get('content-length')) > limit) throw new PayloadTooLarge()
  const body = await req.text()
  if (new TextEncoder().encode(body).byteLength > limit) throw new PayloadTooLarge()
  return body
}

/** `querystring.parse`: repeated keys become arrays, which then fail the string schemas. */
function fields(params: URLSearchParams) {
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of params) {
    if (k === '__proto__') continue
    const prev = out[k]
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v]
  }
  return out
}

/** `express.urlencoded()`: parsed only for a form content type, `undefined` otherwise. */
async function formBody(req: Request) {
  if (mediaType(req) !== 'application/x-www-form-urlencoded') return undefined
  return fields(new URLSearchParams(await text(req, BODY_LIMIT)))
}

/** `express.json()`: strict (an object or array), `undefined` for other content types. */
async function jsonBody(req: Request): Promise<unknown> {
  if (mediaType(req) !== 'application/json') return undefined
  const raw = await text(req, BODY_LIMIT)
  if (!raw.trim()) return {}
  if (!/^\s*[[{]/.test(raw)) throw new InvalidRequestError('Malformed JSON body')
  try { return JSON.parse(raw) } catch { throw new InvalidRequestError('Malformed JSON body') }
}

/** Run a body parser, answering 413 / 400 the way a body-parser failure surfaces. */
async function parse<T>(r: Reply, read: () => Promise<T>): Promise<{ body: T } | { res: Response }> {
  try { return { body: await read() } }
  catch (e) {
    if (e instanceof PayloadTooLarge) return { res: r.json(413, new InvalidRequestError('Request body too large').toResponseObject()) }
    return { res: r.error(e) }
  }
}

// ── Schemas the SDK keeps private to its handlers ──

const ClientAuthorizationParamsSchema = z.object({
  client_id: z.string(),
  redirect_uri: z.string().optional().refine(v => v === undefined || URL.canParse(v), { message: 'redirect_uri must be a valid URL' }),
})
const RequestAuthorizationParamsSchema = z.object({
  response_type: z.literal('code'),
  code_challenge: z.string(),
  code_challenge_method: z.literal('S256'),
  scope: z.string().optional(),
  state: z.string().optional(),
  resource: z.string().url().optional(),
})
const TokenRequestSchema = z.object({ grant_type: z.string() })
const AuthorizationCodeGrantSchema = z.object({
  code: z.string(), code_verifier: z.string(), redirect_uri: z.string().optional(), resource: z.string().url().optional(),
})
const RefreshTokenGrantSchema = z.object({ refresh_token: z.string(), scope: z.string().optional(), resource: z.string().url().optional() })
const ClientAuthenticatedRequestSchema = z.object({ client_id: z.string(), client_secret: z.string().optional() })

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
/** RFC 8252 §7.3: any port for loopback redirect URIs, exact match otherwise (the SDK's rule). */
function redirectUriMatches(requested: string, registered: string) {
  if (requested === registered) return true
  let req: URL, reg: URL
  try { req = new URL(requested); reg = new URL(registered) } catch { return false }
  if (!LOOPBACK_HOSTS.has(req.hostname) || !LOOPBACK_HOSTS.has(reg.hostname)) return false
  return req.protocol === reg.protocol && req.hostname === reg.hostname && req.pathname === reg.pathname && req.search === reg.search
}

function errorRedirect(redirectUri: string, error: OAuthError, state?: string) {
  const url = new URL(redirectUri)
  url.searchParams.set('error', error.errorCode)
  url.searchParams.set('error_description', error.message)
  if (error.errorUri) url.searchParams.set('error_uri', error.errorUri)
  if (state) url.searchParams.set('state', state)
  return url.href
}

/** PKCE S256 (what `pkce-challenge`'s `verifyChallenge` computes), on Web Crypto. */
async function verifyChallenge(verifier: string, challenge: string) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  return btoa(String.fromCharCode(...hash)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === challenge
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

/** RFC 8414 wants HTTPS; the SDK exempts localhost for testing and honours its escape hatch. */
function checkIssuerUrl(issuer: URL) {
  const insecure = ['true', '1'].includes(process.env.MCP_DANGEROUSLY_ALLOW_INSECURE_ISSUER_URL ?? '')
  if (issuer.protocol !== 'https:' && issuer.hostname !== 'localhost' && issuer.hostname !== '127.0.0.1' && !insecure) throw new Error('Issuer URL must be HTTPS')
  if (issuer.hash) throw new Error(`Issuer URL must not have a fragment: ${issuer}`)
  if (issuer.search) throw new Error(`Issuer URL must not have a query string: ${issuer}`)
}

/** The MCP server: OAuth authorization server endpoints plus the stateless `/mcp` endpoint. */
export function mcpServerRoutes(c: Container) {
  const cfg = c.get(ConfigService), oauth = c.get(McpOAuthService), tools = c.get(McpToolsService)
  const issuer = new URL('/', cfg.env.BETTER_AUTH_URL)
  checkIssuerUrl(issuer)
  const at = (path: string) => new URL(path, issuer).href
  const metadata: OAuthMetadata = {
    issuer: issuer.href,
    authorization_endpoint: at('/authorize'),
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint: at('/token'),
    token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: [MCP_SCOPE],
    revocation_endpoint: at('/revoke'),
    revocation_endpoint_auth_methods_supported: ['client_secret_post'],
    registration_endpoint: at('/register'),
  }
  const resource: OAuthProtectedResourceMetadata = {
    resource: new URL(oauth.url).href, authorization_servers: [metadata.issuer], scopes_supported: [MCP_SCOPE], resource_name: 'Lovbase',
  }
  const resourceMetadataUrl = at('/.well-known/oauth-protected-resource/mcp')
  const trusted = (origin: string) => cfg.trustedOrigins.includes(origin) || origin === new URL(cfg.env.BETTER_AUTH_URL).origin

  // The same caps the Express router configured: 300/min per peer, 30/min for registration.
  const limits = {
    authorize: rateLimiter(300, 'You have exceeded the rate limit for authorization requests'),
    token: rateLimiter(300, 'You have exceeded the rate limit for token requests'),
    revoke: rateLimiter(300, 'You have exceeded the rate limit for token revocation requests'),
    register: rateLimiter(30, 'You have exceeded the rate limit for client registration requests'),
  }

  /** The SDK's `authenticateClient`: client_id (and secret, when one was issued) from the form. */
  async function authenticateClient(body: unknown): Promise<OAuthClientInformationFull> {
    const result = ClientAuthenticatedRequestSchema.safeParse(body)
    if (!result.success) throw new InvalidRequestError(String(result.error))
    const { client_id, client_secret } = result.data
    const client = await oauth.clientsStore.getClient(client_id)
    if (!client) throw new InvalidClientError('Invalid client_id')
    if (client.client_secret) {
      if (!client_secret) throw new InvalidClientError('Client secret is required')
      if (client.client_secret !== client_secret) throw new InvalidClientError('Invalid client_secret')
      if (client.client_secret_expires_at && client.client_secret_expires_at < Math.floor(Date.now() / 1000)) throw new InvalidClientError('Client secret has expired')
    }
    return client
  }

  /** The SDK's `requireBearerAuth`: the token's auth info, or the 401/403 to send. */
  async function bearerAuth(req: Request, r: Reply): Promise<AuthInfo | Response> {
    const challenge = (code: string, message: string) =>
      `Bearer error="${code}", error_description="${message}", scope="${MCP_SCOPE}", resource_metadata="${resourceMetadataUrl}"`
    try {
      const header = req.headers.get('authorization')
      if (!header) throw new InvalidTokenError('Missing Authorization header')
      const [type, token] = header.split(' ')
      if (type.toLowerCase() !== 'bearer' || !token) throw new InvalidTokenError("Invalid Authorization header format, expected 'Bearer TOKEN'")
      const info = await oauth.verifyAccessToken(token)
      if (!info.scopes.includes(MCP_SCOPE)) throw new InsufficientScopeError('Insufficient scope')
      if (typeof info.expiresAt !== 'number' || isNaN(info.expiresAt)) throw new InvalidTokenError('Token has no expiration time')
      if (info.expiresAt < Date.now() / 1000) throw new InvalidTokenError('Token has expired')
      return info
    } catch (e) {
      if (e instanceof InvalidTokenError || e instanceof InsufficientScopeError) {
        r.headers.set('WWW-Authenticate', challenge(e.errorCode, e.message))
        return r.json(e instanceof InvalidTokenError ? 401 : 403, e.toResponseObject())
      }
      if (e instanceof OAuthError && !(e instanceof ServerError)) return r.json(400, e.toResponseObject())
      return r.error(e)
    }
  }

  const app = new Hono<HttpEnv>()
  /** Express matched these with or without a trailing slash; so do we. */
  const route = (path: string, handler: (ctx: Context<HttpEnv>) => Promise<Response> | Response) => {
    app.all(path, handler)
    app.all(path + '/', handler)
  }

  for (const [path, body] of [['/.well-known/oauth-authorization-server', metadata], ['/.well-known/oauth-protected-resource/mcp', resource]] as const) {
    route(path, (ctx) => {
      const r = new Reply()
      return anyOrigin(ctx.req.raw, r) ?? allowed(ctx.req.raw, r, ['GET', 'OPTIONS']) ?? r.json(200, body)
    })
  }

  route('/authorize', async (ctx) => {
    const req = ctx.req.raw, r = new Reply()
    const refused = allowed(req, r, ['GET', 'POST'])
    if (refused) return refused
    const parsed = req.method === 'POST' ? await parse(r, () => formBody(req)) : { body: fields(new URL(req.url).searchParams) }
    if ('res' in parsed) return parsed.res
    const limited = limits.authorize(peer(ctx), r)
    if (limited) return limited
    r.headers.set('Cache-Control', 'no-store')
    // Phase 1: client and redirect URI. Until both are known, errors are answered directly.
    let client: OAuthClientInformationFull, redirectUri: string
    try {
      const result = ClientAuthorizationParamsSchema.safeParse(parsed.body)
      if (!result.success) throw new InvalidRequestError(result.error.message)
      const found = await oauth.clientsStore.getClient(result.data.client_id)
      if (!found) throw new InvalidClientError('Invalid client_id')
      client = found
      const requested = result.data.redirect_uri
      if (requested !== undefined) {
        if (!client.redirect_uris.some(registered => redirectUriMatches(requested, registered))) throw new InvalidRequestError('Unregistered redirect_uri')
        redirectUri = requested
      } else if (client.redirect_uris.length === 1) redirectUri = client.redirect_uris[0]
      else throw new InvalidRequestError('redirect_uri must be specified when client has multiple registered URIs')
    } catch (e) { return r.error(e) }
    // Phase 2: everything else. Errors now go back to the client through its redirect URI.
    let state: string | undefined
    try {
      const result = RequestAuthorizationParamsSchema.safeParse(parsed.body)
      if (!result.success) throw new InvalidRequestError(result.error.message)
      const { scope, code_challenge, resource: target } = result.data
      state = result.data.state
      const consent = await oauth.authorize(client, {
        state, scopes: scope !== undefined ? scope.split(' ') : [], redirectUri, codeChallenge: code_challenge,
        resource: target ? new URL(target) : undefined,
      })
      return r.redirect(consent)
    } catch (e) {
      if (!(e instanceof OAuthError)) log.error(e instanceof Error ? (e.stack ?? e.message) : String(e))
      return r.redirect(errorRedirect(redirectUri, e instanceof OAuthError ? e : new ServerError('Internal Server Error'), state))
    }
  })

  route('/token', async (ctx) => {
    const req = ctx.req.raw, r = new Reply()
    const early = anyOrigin(req, r) ?? allowed(req, r, ['POST'])
    if (early) return early
    const parsed = await parse(r, () => formBody(req))
    if ('res' in parsed) return parsed.res
    const limited = limits.token(peer(ctx), r)
    if (limited) return limited
    const body = parsed.body
    let client: OAuthClientInformationFull
    try { client = await authenticateClient(body) } catch (e) { return r.error(e) }
    r.headers.set('Cache-Control', 'no-store')
    try {
      const request = TokenRequestSchema.safeParse(body)
      if (!request.success) throw new InvalidRequestError(request.error.message)
      switch (request.data.grant_type) {
        case 'authorization_code': {
          const grant = AuthorizationCodeGrantSchema.safeParse(body)
          if (!grant.success) throw new InvalidRequestError(grant.error.message)
          const { code, code_verifier, redirect_uri, resource: target } = grant.data
          const challenge = await oauth.challengeForAuthorizationCode(client, code)
          if (!(await verifyChallenge(code_verifier, challenge))) throw new InvalidGrantError('code_verifier does not match the challenge')
          return r.json(200, await oauth.exchangeAuthorizationCode(client, code, undefined, redirect_uri, target ? new URL(target) : undefined))
        }
        case 'refresh_token': {
          const grant = RefreshTokenGrantSchema.safeParse(body)
          if (!grant.success) throw new InvalidRequestError(grant.error.message)
          const { refresh_token, scope, resource: target } = grant.data
          return r.json(200, await oauth.exchangeRefreshToken(client, refresh_token, scope?.split(' '), target ? new URL(target) : undefined))
        }
        default:
          throw new UnsupportedGrantTypeError('The grant type is not supported by this authorization server.')
      }
    } catch (e) { return r.error(e) }
  })

  route('/register', async (ctx) => {
    const req = ctx.req.raw, r = new Reply()
    const early = anyOrigin(req, r) ?? allowed(req, r, ['POST'])
    if (early) return early
    const parsed = await parse(r, () => jsonBody(req))
    if ('res' in parsed) return parsed.res
    const limited = limits.register(peer(ctx), r)
    if (limited) return limited
    r.headers.set('Cache-Control', 'no-store')
    try {
      const result = OAuthClientMetadataSchema.safeParse(parsed.body)
      if (!result.success) throw new InvalidClientMetadataError(result.error.message)
      const isPublic = result.data.token_endpoint_auth_method === 'none'
      const issuedAt = Math.floor(Date.now() / 1000)
      const info: OAuthClientInformationFull = {
        ...result.data,
        client_secret: isPublic ? undefined : hex(crypto.getRandomValues(new Uint8Array(32))),
        client_secret_expires_at: isPublic ? undefined : issuedAt + 30 * 24 * 60 * 60,
        client_id: crypto.randomUUID(), client_id_issued_at: issuedAt,
      }
      return r.json(201, await oauth.clientsStore.registerClient!(info))
    } catch (e) { return r.error(e) }
  })

  route('/revoke', async (ctx) => {
    const req = ctx.req.raw, r = new Reply()
    const early = anyOrigin(req, r) ?? allowed(req, r, ['POST'])
    if (early) return early
    const parsed = await parse(r, () => formBody(req))
    if ('res' in parsed) return parsed.res
    const limited = limits.revoke(peer(ctx), r)
    if (limited) return limited
    let client: OAuthClientInformationFull
    try { client = await authenticateClient(parsed.body) } catch (e) { return r.error(e) }
    r.headers.set('Cache-Control', 'no-store')
    try {
      const result = OAuthTokenRevocationRequestSchema.safeParse(parsed.body)
      if (!result.success) throw new InvalidRequestError(result.error.message)
      await oauth.revokeToken(client, result.data)
      return r.json(200, {})
    } catch (e) { return r.error(e) }
  })

  // Exact path: /mcp/authorize is the consent page, which belongs to the web app.
  route('/mcp', async (ctx) => {
    const req = ctx.req.raw, r = new Reply()
    r.headers.set('Cache-Control', 'no-store')
    const origin = req.headers.get('origin')
    if (origin && !trusted(origin)) return r.json(403, { error: 'Untrusted Origin' })
    if (origin) {
      r.headers.set('Access-Control-Allow-Origin', origin)
      r.headers.set('Vary', 'Origin')
      r.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version')
      r.headers.set('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS')
      r.headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate')
    }
    if (req.method === 'OPTIONS') return r.empty(204)
    const auth = await bearerAuth(req, r)
    if (auth instanceof Response) return auth
    if (req.method !== 'POST') {
      r.headers.set('Allow', 'POST, OPTIONS')
      return r.json(405, { error: 'Use stateless Streamable HTTP POST requests' })
    }
    // Stateless: a fresh server and transport per request, answered with JSON rather than SSE,
    // so everything is done by the time the response exists and both can close straight away.
    const server = await tools.server(String(auth.extra!.userId), auth.clientId)
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MCP_BODY_LIMIT })
    try {
      await server.connect(transport)
      const res = await transport.handleRequest(req, { authInfo: auth })
      for (const [k, v] of res.headers) r.headers.set(k, v)
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: r.headers })
    } finally { await transport.close(); await server.close() }
  })

  return app
}
