import { Hono } from 'hono'
import type { Container } from '../di'
import { onError, type HttpEnv } from './kit'
import { eventsRoutes } from '../common/events.routes'
import { authRoutes } from '../modules/auth/auth.routes'
import { ingestRoutes } from '../modules/ingest/ingest.routes'
import { referencesRoutes } from '../modules/references/references.routes'
import { storageQuotaRoutes } from '../modules/limits/storage-quota.routes'
import { llmRelayRoutes } from '../modules/agent/llm-relay.routes'
import { chatRoutes } from '../modules/agent/chat.routes'
import { feedbackRoutes } from '../modules/feedback/feedback.routes'
import { avatarsRoutes } from '../modules/storage/avatars.routes'
import { filesRoutes } from '../modules/storage/files.routes'
import { snapshotRoutes } from '../modules/storage/snapshot.routes'
import { mcpClientRoutes } from '../modules/integrations/mcp.routes'
import { integrationsRoutes } from '../modules/integrations/integrations.routes'
import { computersRoutes } from '../modules/computers/computers.routes'
import { pushRoutes } from '../modules/push/push.routes'
import { exportsRoutes } from '../modules/entitlements/exports.routes'
import { billingRoutes } from '../modules/billing/billing.routes'
import { analyticsEventsRoutes } from '../modules/analytics/events.routes'
import { inventoryRoutes, ledgerRoutes, product3dRoutes } from '../modules/templates/templates.routes'
import { dataRoutes } from '../modules/data/data.routes'
import { mcpServerRoutes } from '../modules/mcp-server/mcp.routes'
import { ConfigService } from '../config/config.service'

export type Fallback = (req: Request) => Response | Promise<Response>

/**
 * The whole HTTP API as one fetch handler. Anything it does not answer goes to `fallback` — the
 * web app's SSR handler in production — so neither side keeps a list of the other's paths.
 */
export function createHttp(c: Container, fallback?: Fallback) {
  const app = new Hono<HttpEnv>()
  // The MCP server first, as it was when Express mounted its router ahead of everything: its OAuth
  // endpoints sit at the root (/authorize, /token, /register, /revoke, /.well-known/oauth-*) and
  // the protocol at /mcp exactly, so /mcp/authorize still reaches the web app's consent page.
  if (c.get(ConfigService).mcpServerEnabled) app.route('/', mcpServerRoutes(c))
  // Data API: the generated apps' own endpoints first, then the general workspace routes, whose
  // `OPTIONS /*` preflight would otherwise answer for them. `/w/:id` is the pre-rename path.
  const events = analyticsEventsRoutes(c), inventory = inventoryRoutes(c), product3d = product3dRoutes(c), ledger = ledgerRoutes(c), data = dataRoutes(c)
  for (const base of ['/api/data/:workspaceId', '/w/:workspaceId']) app.route(`${base}/events`, events)
  app.route('/api/data/:workspaceId/inventory', inventory)
  app.route('/api/data/:workspaceId/product-3d', product3d)
  app.route('/api/data/:workspaceId/ledger', ledger)
  for (const base of ['/api/data/:workspaceId', '/w/:workspaceId']) app.route(base, data)

  const integrations = integrationsRoutes(c)
  app
    .route('/api/auth', authRoutes(c))
    .route('/api/events', eventsRoutes(c))
    .route('/api/chat', chatRoutes(c))
    .route('/api/llm', llmRelayRoutes(c))
    .route('/api/reference-tools', referencesRoutes(c))
    .route('/api/internal/storage-quota', storageQuotaRoutes(c))
    .route('/api/feedback', feedbackRoutes(c))
    .route('/api/avatar', avatarsRoutes(c))
    .route('/api/files', filesRoutes(c))
    .route('/api/snap', snapshotRoutes(c))
    .route('/api/integrations/mcp', mcpClientRoutes(c))
    .route('/api/integrations', integrations)
    .route('/api/integrations/google', integrations)
    .route('/api/computers', computersRoutes(c))
    .route('/api/push', pushRoutes(c))
    .route('/api/projects/:projectId/export', exportsRoutes(c))
    .route('/api/billing', billingRoutes(c))
    .route('/ingest', ingestRoutes(c))

  app.onError(onError)
  app.notFound((ctx) => (fallback ? fallback(ctx.req.raw) : ctx.json({ message: 'Cannot ' + ctx.req.method + ' ' + new URL(ctx.req.url).pathname, statusCode: 404 }, 404)))
  return app
}
