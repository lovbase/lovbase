import 'reflect-metadata'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Container } from '../src/di'
import { Unauthorized } from '../src/common/errors'
import { onError, type HttpEnv } from '../src/http/kit'
import { AccessService } from '../src/modules/auth/access.service'
import { McpService } from '../src/modules/integrations/mcp.service'
import { mcpClientRoutes } from '../src/modules/integrations/mcp.routes'

test('OAuth metadata is public but the callback still requires a signed-in user', async () => {
  let authChecks = 0
  const c = new Container()
    .provide(AccessService, () => ({ requireUser: async () => { authChecks++; throw new Unauthorized() } }) as unknown as AccessService)
    .provide(McpService, () => ({ clientMetadataDocument: { client_name: 'Lovbase' } }) as unknown as McpService)
  const app = new Hono<HttpEnv>().route('/api/integrations/mcp', mcpClientRoutes(c)).onError(onError)

  const metadata = await app.request('/api/integrations/mcp/client-metadata')
  expect(metadata.status).toBe(200)
  expect(await metadata.json()).toEqual({ client_name: 'Lovbase' })
  expect(authChecks).toBe(0)

  const callback = await app.request('/api/integrations/mcp/callback?state=x')
  expect(callback.status).toBe(401)
  expect(await callback.json()).toEqual({ error: 'Please sign in first' })
  expect(authChecks).toBe(1)
})
