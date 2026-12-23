import { WorkspacesService } from '../src/modules/workspaces/workspaces.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import 'reflect-metadata'
import { beforeAll, afterAll, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { McpOAuthService, MCP_SCOPE } from '../src/modules/mcp-server/oauth.service'
import { McpToolsService } from '../src/modules/mcp-server/tools.service'
import { mcpServerRoutes } from '../src/modules/mcp-server/mcp.routes'
import { Container } from '../src/di'
import { onError, type HttpEnv } from '../src/http/kit'
import { AccountsService } from '../src/modules/accounts/accounts.service'
import { AccessService, type UserCtx } from '../src/modules/auth/access.service'
import { AppsService } from '../src/modules/apps/apps.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { ConversationService } from '../src/modules/projects/conversation.service'
import { ProjectDatabase } from '@lovbase/core/projectdb'
import { LocalEngine } from '@lovbase/core/projectdb/local'
import { JobRepository } from '../src/modules/jobs/job.repository'
import { sourcePath } from '../src/modules/development/files'
import { isoIn } from '../src/database/sql'

const pool = localPool(':memory:')
const query = (sql: string, params?: unknown[]) => pool.query(sql, params)
const schema = new SchemaService(pool)
let cfg: ConfigService, oauth: McpOAuthService, tools: McpToolsService
let origin: string, server: ReturnType<typeof Bun.serve>, app: Hono<HttpEnv>
let clientInfo: any
const verifier = 'v'.repeat(64)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const redirectUri = 'http://127.0.0.1:17892/callback'
const owner = { user: { id: 'owner', email: 'owner@test.invalid', name: 'Owner', image: null, isAdmin: false, plan: 'free' } } as UserCtx
const other = { user: { ...owner.user, id: 'other' } } as UserCtx
let credits = 0, enqueued = 0
let jobs: JobRepository
const projectDb = new ProjectDatabase(new LocalEngine(':memory:'))
let bookmarks = 0
/** The owner's database: what `ProjectDataService` does around it is tested on its own. */
const data = {
  query: async (_project: unknown, sql: string, params: unknown[], scope: 'owner' | 'app') => {
    const r = projectDb.query(sql,params,{ scope })
    return r.kind === 'ddl' ? { ...r, bookmark: `b${++bookmarks}` } : r
  },
  describe: async () => projectDb.describe(),
}

beforeAll(async () => {
  await schema.ready()
  await query(`INSERT INTO "user"(id,name,email) VALUES('owner','Owner','owner@test.invalid'),('other','Other','other@test.invalid')`)
  await query(`INSERT INTO lb_projects(id,workspace_id,name,ir,api_token) VALUES
    ('owned','owner','Owned','{"entities":[]}','DO-NOT-EXPOSE'),('foreign','other','Foreign','{"entities":[]}','FOREIGN-SECRET')`)
  await query(`INSERT INTO lb_apps(id,project_id,name) VALUES('app','owned','Main'),('foreign-app','foreign','Foreign')`)
  projectDb.query('CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT)',[],{ scope:'owner' })
  projectDb.query("INSERT INTO items VALUES(1,'original')",[],{ scope:'owner' })
  // The routes as createHttp mounts them, with the web app's consent page as the fallback.
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req, srv) => app.fetch(req, srv) })
  origin = `http://127.0.0.1:${server.port}`
  cfg = ConfigService.of({ BETTER_AUTH_URL: origin, MCP_SERVER_ENABLED: 'true' })
  oauth = new McpOAuthService(pool,schema,cfg)
  const limits=new LimitsService(pool,cfg,schema)
  const accounts = new AccountsService(pool,schema,new WorkspacesService(pool,schema)), apps = new AppsService(pool,schema,limits)
  const projects = new ProjectsService(pool,schema,data as any,limits)
  const access = new AccessService({} as any,accounts,projects,apps,cfg,new WorkspacesService(pool,schema))
  jobs = new JobRepository(pool,schema,limits)
  tools = new McpToolsService(pool,access,accounts,projects,apps,{ write: async (_ctx: unknown,path: string) => ({ ok: true,path,version: 2 }) } as any,data as any,
    { allowRequest: () => true, assertWithinQuota: async () => {} } as any,
    { assert: async () => { credits++ } } as any,{ configFor: async () => ({}) } as any,jobs,
    { enqueue: async () => { enqueued++; return true }, cancel: async () => {} } as any,new ConversationService(pool,schema),cfg)
  const c = new Container().provide(ConfigService,() => cfg).provide(McpOAuthService,() => oauth).provide(McpToolsService,() => tools)
  app = new Hono<HttpEnv>().route('/',mcpServerRoutes(c)).onError(onError)
  app.notFound(ctx => new URL(ctx.req.url).pathname === '/mcp/authorize' ? ctx.text('consent UI') : ctx.text('web app 404',404))
  const response = await fetch(origin+'/register',{ method: 'POST',headers: { 'content-type':'application/json' },body: JSON.stringify({ client_name:'Test client', redirect_uris:[redirectUri], token_endpoint_auth_method:'none' }) })
  expect(response.status).toBe(201)
  clientInfo = await response.json()
},30_000)
afterAll(async () => { await server.stop(true); await pool.end() })

async function authorization(ctx: UserCtx = owner) {
  const params = new URLSearchParams({ client_id: clientInfo.client_id,redirect_uri: redirectUri,response_type:'code',code_challenge:challenge,code_challenge_method:'S256',scope:MCP_SCOPE,state:'client-state',resource:origin+'/mcp' })
  const r = await fetch(origin+'/authorize?'+params,{ redirect:'manual' })
  expect(r.status).toBe(302)
  const location = new URL(r.headers.get('location')!)
  const request = location.searchParams.get('request')!
  expect((await fetch(location)).status).toBe(200)
  await oauth.consentRequest(ctx,request)
  return request
}
async function token(code: string, extra: Record<string,string> = {}) {
  return fetch(origin+'/token',{ method:'POST',body:new URLSearchParams({ grant_type:'authorization_code',client_id:clientInfo.client_id,code,redirect_uri:redirectUri,code_verifier:verifier,resource:origin+'/mcp',...extra }) })
}
async function grant() {
  const request = await authorization()
  const { redirect } = await oauth.decide(owner,request,true)
  expect(new URL(redirect).searchParams.get('state')).toBe('client-state')
  const code = new URL(redirect).searchParams.get('code')!
  const response = await token(code)
  expect(response.status).toBe(200)
  return { ...await response.json() as any,code }
}
async function connect(accessToken: string) {
  const client = new Client({ name:'test-client',version:'1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{ requestInit: { headers:{ Authorization:`Bearer ${accessToken}` } } }))
  return client
}

test('discovery, stateless protocol and consent route coexist',async () => {
  const unauthorized = await fetch(origin+'/mcp')
  expect(unauthorized.status).toBe(401)
  expect(unauthorized.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp')
  const prm = await (await fetch(origin+'/.well-known/oauth-protected-resource/mcp')).json() as any
  expect(prm.resource).toBe(origin+'/mcp')
  const meta = await (await fetch(origin+'/.well-known/oauth-authorization-server')).json() as any
  expect(meta.code_challenge_methods_supported).toEqual(['S256'])
  const g = await grant(), client = await connect(g.access_token)
  try {
    const list = await client.listTools()
    expect(list.tools).toHaveLength(18)
    expect(list.tools.every(t => t.inputSchema && t.outputSchema)).toBe(true)
    expect(list.tools.find(t => t.name==='query_database')?.annotations?.readOnlyHint).toBe(true)
    expect(list.tools.some(t => /delete_project|delete_app|unpublish/.test(t.name))).toBe(false)
    const write = await client.callTool({ name:'write_file',arguments:{projectId:'owned',appId:'app',path:'src/App.tsx',content:'test',expectedVersion:1} })
    expect(write.structuredContent).toEqual({version:2})
    const result = await client.callTool({ name:'list_projects',arguments:{} })
    expect(JSON.stringify(result)).toContain('Owned')
    expect(JSON.stringify(result)).not.toContain('Foreign')
    expect(JSON.stringify(result)).not.toContain('DO-NOT-EXPOSE')
    const denied = await client.callTool({ name:'get_project',arguments:{ projectId:'foreign' } })
    expect(denied.isError).toBe(true)
    const foreignApp = await client.callTool({ name:'rename_app',arguments:{ projectId:'owned',appId:'foreign-app',name:'bad' } })
    expect(foreignApp.isError).toBe(true)
  } finally { await client.close() }
})

test('PKCE, callback, resource, consent binding, expiry and one-use codes',async () => {
  const request = await authorization()
  await expect(oauth.consentRequest(other,request)).rejects.toThrow()
  await expect(oauth.decide(other,request,true)).rejects.toThrow()
  const { redirect } = await oauth.decide(owner,request,true)
  const code = new URL(redirect).searchParams.get('code')!
  expect((await token(code,{ code_verifier:'wrong' })).status).toBe(400)
  expect((await token(code,{ redirect_uri:'http://127.0.0.1:17892/other' })).status).toBe(400)
  expect((await token(code,{ resource:origin+'/wrong' })).status).toBe(400)
  expect((await token(code)).status).toBe(200)
  expect((await token(code)).status).toBe(400)
  await expect(oauth.decide(owner,request,true)).rejects.toThrow()
  const expired = await authorization()
  await query('UPDATE lb_mcp_authorizations SET expires_at=$2 WHERE id=$1',[expired,isoIn(-1000)])
  await expect(oauth.decide(owner,expired,true)).rejects.toThrow()
  const refused = await authorization()
  const denial = await oauth.decide(owner,refused,false)
  expect(new URL(denial.redirect).searchParams.get('error')).toBe('access_denied')
  const bad = await fetch(origin+'/authorize?'+new URLSearchParams({ client_id:clientInfo.client_id,redirect_uri:'https://attacker.test/callback' }),{redirect:'manual'})
  expect(bad.status).toBe(400); expect(bad.headers.get('location')).toBeNull()
})

test('refresh rotates, replay revokes grant, and tokens survive provider reconstruction',async () => {
  const g = await grant()
  const restarted = new McpOAuthService(pool,schema,cfg)
  expect((await restarted.verifyAccessToken(g.access_token)).extra.userId).toBe('owner')
  const rotated = await restarted.exchangeRefreshToken(clientInfo,g.refresh_token)
  expect(rotated.refresh_token).not.toBe(g.refresh_token)
  await expect(restarted.exchangeRefreshToken(clientInfo,g.refresh_token)).rejects.toThrow()
  await expect(restarted.verifyAccessToken(rotated.access_token)).rejects.toThrow()
  const fresh = await grant()
  const info = await restarted.verifyAccessToken(fresh.access_token)
  await restarted.revoke(other,info.extra.grantId)
  await expect(restarted.verifyAccessToken(fresh.access_token)).resolves.toBeDefined()
  await restarted.revoke(owner,info.extra.grantId)
  await expect(restarted.verifyAccessToken(fresh.access_token)).rejects.toThrow()
  await expect(restarted.exchangeRefreshToken(clientInfo,fresh.refresh_token)).rejects.toThrow()
  const rows = await query('SELECT hash FROM lb_mcp_tokens')
  expect(JSON.stringify(rows.rows)).not.toContain(fresh.access_token)
})

test('query_database only reads; execute_database changes rows and the schema, with a bookmark',async () => {
  const g = await grant(), client = await connect(g.access_token)
  try {
    expect((await client.callTool({ name:'query_database',arguments:{projectId:'owned',sql:"UPDATE items SET label='forbidden' WHERE id=1"} })).isError).toBe(true)
    const result = await client.callTool({ name:'query_database',arguments:{projectId:'owned',sql:'SELECT * FROM items'} })
    expect(JSON.stringify(result)).toContain('original')
    expect((await client.callTool({ name:'execute_database',arguments:{projectId:'owned',sql:'UPDATE items SET label=$1 WHERE id=$2',params:['changed',1]} })).isError).not.toBe(true)
    expect((await client.callTool({ name:'query_database',arguments:{projectId:'owned',sql:'SELECT * FROM lb_mcp_tokens'} })).isError).toBe(true)
    const ddl = await client.callTool({ name:'execute_database',arguments:{projectId:'owned',sql:'ALTER TABLE items ADD COLUMN done BOOLEAN NOT NULL DEFAULT 0'} })
    expect(ddl.structuredContent).toMatchObject({ kind:'ddl', bookmark:'b1' })
    const schema = await client.callTool({ name:'get_schema',arguments:{projectId:'owned'} })
    expect((schema.structuredContent as any).ddl).toContain('done BOOLEAN')
    expect(JSON.stringify((schema.structuredContent as any).ir.entities)).toContain('items.label')
  } finally { await client.close() }
})

test('durable tasks are scoped, idempotent and do not overwrite conversations for builds',async () => {
  const g = await grant(), client = await connect(g.access_token)
  try {
    await query(`INSERT INTO lb_chat(project_id,messages) VALUES('owned','[{"id":"old","role":"user","parts":[{"type":"text","text":"Keep me"}]}]')`)
    const args = {projectId:'owned',appId:'app',requestId:'build-one'}
    const first = await client.callTool({name:'build_app',arguments:args})
    expect(first.isError).not.toBe(true)
    const taskId = (first.structuredContent as any).taskId
    // Use a real bearer token for the second account to exercise the HTTP ownership boundary.
    const foreignRequest = await authorization(other)
    const foreignDecision = await oauth.decide(other,foreignRequest,true)
    const foreignTokens = await (await token(new URL(foreignDecision.redirect).searchParams.get('code')!)).json() as any
    const foreignClient = await connect(foreignTokens.access_token)
    try {
      expect((await foreignClient.callTool({name:'get_task',arguments:{taskId}})).isError).toBe(true)
      expect((await foreignClient.callTool({name:'cancel_task',arguments:{taskId}})).isError).toBe(true)
    } finally { await foreignClient.close() }
    const second = await client.callTool({name:'build_app',arguments:args})
    expect((second.structuredContent as any).taskId).toBe(taskId)
    expect(enqueued).toBe(1); expect(credits).toBe(0)
    expect(JSON.stringify((await query("SELECT messages FROM lb_chat WHERE project_id='owned'")).rows)).toContain('Keep me')
    await jobs.finish(taskId,'succeeded',undefined,{ok:true,url:'https://example.test'})
    const task = await client.callTool({name:'get_task',arguments:{taskId}})
    expect(task.structuredContent).toMatchObject({status:'succeeded',result:{ok:true,url:'https://example.test'}})
    const agent = await client.callTool({name:'start_agent_run',arguments:{...args,requestId:'agent-one',prompt:'Build a CRM'}})
    expect(agent.isError).not.toBe(true); expect(credits).toBe(1)
    const mismatch = await client.callTool({name:'start_agent_run',arguments:{...args,requestId:'agent-one',prompt:'Different prompt'}})
    expect(mismatch.isError).toBe(true)
    await client.callTool({name:'cancel_task',arguments:{taskId:(agent.structuredContent as any).taskId}})
    const cancelled = await client.callTool({name:'get_task',arguments:{taskId:(agent.structuredContent as any).taskId}})
    expect(cancelled.structuredContent).toMatchObject({status:'cancelled'})
  } finally { await client.close() }
})

test('source paths refuse traversal and credential/internal files',() => {
  for (const path of ['../secret','/etc/passwd','src/../../x','src\\x','.env','.env.production','src/.env','.git/config','AGENTS.md','src/AGENTS.md','a\0b','.ssh/id_rsa','.pi/agent/models.json','dist/index.html']) expect(() => sourcePath(path)).toThrow()
  expect(sourcePath('src/components/App.tsx')).toBe('src/components/App.tsx')
})

// ── The HTTP surface itself (formerly the SDK's Express router) ──

const form = (body: Record<string,string>) => ({ method:'POST',body:new URLSearchParams(body) })
const rpc = (body: unknown, headers: Record<string,string> = {}) => fetch(origin+'/mcp',{ method:'POST',
  headers:{ 'content-type':'application/json',accept:'application/json, text/event-stream',...headers },body:JSON.stringify(body) })

test('metadata endpoints: shapes, open CORS and method checks',async () => {
  const meta = await fetch(origin+'/.well-known/oauth-authorization-server',{ headers:{ origin:'https://anywhere.test' } })
  expect(meta.status).toBe(200)
  expect(meta.headers.get('access-control-allow-origin')).toBe('*')
  expect(await meta.json()).toEqual({ issuer:origin+'/',authorization_endpoint:origin+'/authorize',response_types_supported:['code'],
    code_challenge_methods_supported:['S256'],token_endpoint:origin+'/token',token_endpoint_auth_methods_supported:['client_secret_post','none'],
    grant_types_supported:['authorization_code','refresh_token'],scopes_supported:[MCP_SCOPE],revocation_endpoint:origin+'/revoke',
    revocation_endpoint_auth_methods_supported:['client_secret_post'],registration_endpoint:origin+'/register' })
  expect(await (await fetch(origin+'/.well-known/oauth-protected-resource/mcp')).json())
    .toEqual({ resource:origin+'/mcp',authorization_servers:[origin+'/'],scopes_supported:[MCP_SCOPE],resource_name:'Lovbase' })
  const preflight = await fetch(origin+'/.well-known/oauth-authorization-server',{ method:'OPTIONS',headers:{ 'access-control-request-headers':'mcp-protocol-version' } })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-headers')).toBe('mcp-protocol-version')
  const post = await fetch(origin+'/.well-known/oauth-authorization-server',{ method:'POST' })
  expect(post.status).toBe(405); expect(post.headers.get('allow')).toBe('GET, OPTIONS')
  expect(await post.json()).toMatchObject({ error:'method_not_allowed' })
  expect((await fetch(origin+'/token')).status).toBe(405)
  expect((await fetch(origin+'/token',{ method:'OPTIONS' })).status).toBe(204)
})

test('registration validates metadata and issues a public client',async () => {
  const register = (body: unknown) => fetch(origin+'/register',{ method:'POST',headers:{ 'content-type':'application/json' },body:JSON.stringify(body) })
  const ok = await register({ client_name:'Another',redirect_uris:['https://client.example/cb'],token_endpoint_auth_method:'none' })
  expect(ok.status).toBe(201); expect(ok.headers.get('cache-control')).toBe('no-store')
  const info = await ok.json() as any
  expect(info).toMatchObject({ client_name:'Another',redirect_uris:['https://client.example/cb'],token_endpoint_auth_method:'none',scope:MCP_SCOPE })
  expect(info.client_secret).toBeUndefined()
  for (const body of [{ redirect_uris:['http://evil.example/cb'] },{ redirect_uris:'nope' },{ redirect_uris:['https://x.example/cb'],token_endpoint_auth_method:'client_secret_post' }]) {
    const bad = await register(body)
    expect(bad.status).toBe(400); expect(await bad.json()).toMatchObject({ error:'invalid_client_metadata' })
  }
  expect((await fetch(origin+'/register',{ method:'POST',headers:{ 'content-type':'application/json' },body:'{bad' })).status).toBe(400)
})

test('authorize and token over HTTP: PKCE, refresh, revocation and OAuth errors',async () => {
  // Phase-two errors go back to the client's redirect URI (with its state once the request parsed).
  const unsupported = await fetch(origin+'/authorize?'+new URLSearchParams({ client_id:clientInfo.client_id,redirect_uri:redirectUri,response_type:'code',code_challenge:challenge,code_challenge_method:'plain',state:'s1' }),{ redirect:'manual' })
  expect(unsupported.status).toBe(302)
  const back = new URL(unsupported.headers.get('location')!)
  expect(back.origin+back.pathname).toBe(redirectUri); expect(back.searchParams.get('error')).toBe('invalid_request')
  const badScope = await fetch(origin+'/authorize?'+new URLSearchParams({ client_id:clientInfo.client_id,response_type:'code',code_challenge:challenge,code_challenge_method:'S256',scope:'other',state:'s1' }),{ redirect:'manual' })
  expect(Object.fromEntries(new URL(badScope.headers.get('location')!).searchParams)).toMatchObject({ error:'invalid_scope',state:'s1' })
  const unknown = await fetch(origin+'/authorize?client_id=nobody',{ redirect:'manual' })
  expect(unknown.status).toBe(400); expect(await unknown.json()).toMatchObject({ error:'invalid_client' })
  // Loopback redirect URIs may use any port (RFC 8252).
  const otherPort = await fetch(origin+'/authorize?'+new URLSearchParams({ client_id:clientInfo.client_id,redirect_uri:'http://127.0.0.1:1/callback',response_type:'code',code_challenge:challenge,code_challenge_method:'S256' }),{ redirect:'manual' })
  expect(new URL(otherPort.headers.get('location')!).pathname).toBe('/mcp/authorize')

  const g = await grant()
  expect(g).toMatchObject({ token_type:'Bearer',expires_in:3600,scope:MCP_SCOPE })
  const wrongGrant = await fetch(origin+'/token',form({ grant_type:'password',client_id:clientInfo.client_id }))
  expect(wrongGrant.status).toBe(400); expect(await wrongGrant.json()).toMatchObject({ error:'unsupported_grant_type' })
  const noClient = await fetch(origin+'/token',form({ grant_type:'refresh_token',client_id:'nobody',refresh_token:'x' }))
  expect(await noClient.json()).toMatchObject({ error:'invalid_client' })
  const json = await fetch(origin+'/token',{ method:'POST',headers:{ 'content-type':'application/json' },body:JSON.stringify({ grant_type:'refresh_token' }) })
  expect(json.status).toBe(400); expect(await json.json()).toMatchObject({ error:'invalid_request' })
  const refreshed = await fetch(origin+'/token',form({ grant_type:'refresh_token',client_id:clientInfo.client_id,refresh_token:g.refresh_token }))
  expect(refreshed.status).toBe(200); expect(refreshed.headers.get('cache-control')).toBe('no-store')
  const next = await refreshed.json() as any
  expect((await rpc({ jsonrpc:'2.0',id:1,method:'tools/list' },{ authorization:`Bearer ${next.access_token}` })).status).toBe(200)
  const revoked = await fetch(origin+'/revoke',form({ client_id:clientInfo.client_id,token:next.refresh_token }))
  expect(revoked.status).toBe(200); expect(await revoked.json()).toEqual({})
  expect((await rpc({ jsonrpc:'2.0',id:1,method:'tools/list' },{ authorization:`Bearer ${next.access_token}` })).status).toBe(401)
})

test('/mcp: bearer challenges, CORS, origin check, methods and the consent page fallthrough',async () => {
  const missing = await rpc({ jsonrpc:'2.0',id:1,method:'tools/list' })
  expect(missing.status).toBe(401); expect(missing.headers.get('cache-control')).toBe('no-store')
  expect(missing.headers.get('www-authenticate')).toBe(`Bearer error="invalid_token", error_description="Missing Authorization header", scope="${MCP_SCOPE}", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`)
  expect(await missing.json()).toEqual({ error:'invalid_token',error_description:'Missing Authorization header' })
  const invalid = await rpc({ jsonrpc:'2.0',id:1,method:'tools/list' },{ authorization:'Bearer nope' })
  expect(invalid.status).toBe(401); expect(invalid.headers.get('www-authenticate')).toContain('error_description="Invalid or expired token"')
  expect((await rpc({},{ authorization:'Basic abc' })).status).toBe(401)

  const g = await grant(), auth = { authorization:`Bearer ${g.access_token}` }
  const list = await rpc({ jsonrpc:'2.0',id:7,method:'tools/list' },{ ...auth,origin })
  expect(list.status).toBe(200)
  expect(list.headers.get('access-control-allow-origin')).toBe(origin)
  expect(list.headers.get('content-type')).toContain('application/json')
  const body = await list.json() as any
  expect(body.id).toBe(7); expect(body.result.tools).toHaveLength(18)

  const preflight = await fetch(origin+'/mcp',{ method:'OPTIONS',headers:{ origin } })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, GET, DELETE, OPTIONS')
  expect(preflight.headers.get('access-control-expose-headers')).toBe('WWW-Authenticate')
  const untrusted = await rpc({ jsonrpc:'2.0',id:1,method:'tools/list' },{ ...auth,origin:'https://evil.example' })
  expect(untrusted.status).toBe(403); expect(await untrusted.json()).toEqual({ error:'Untrusted Origin' })

  const get = await fetch(origin+'/mcp',{ headers:auth })
  expect(get.status).toBe(405); expect(get.headers.get('allow')).toBe('POST, OPTIONS')
  expect((await fetch(origin+'/mcp',{ method:'DELETE',headers:auth })).status).toBe(405)
  expect(await (await fetch(origin+'/mcp/authorize?request=x')).text()).toBe('consent UI')
  expect((await fetch(origin+'/mcp/other')).status).toBe(404)
})

test('registration is rate limited per peer',async () => {
  let status = 0, res: Response | undefined
  for (let i = 0; i < 40 && status !== 429; i++) {
    res = await fetch(origin+'/register',{ method:'POST',headers:{ 'content-type':'application/json' },body:'{}' })
    status = res.status
  }
  expect(status).toBe(429)
  expect(res!.headers.get('ratelimit-limit')).toBe('30'); expect(res!.headers.get('retry-after')).toBeTruthy()
  expect(await res!.json()).toMatchObject({ error:'too_many_requests' })
})
