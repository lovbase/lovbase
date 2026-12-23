import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { UIMessage, UIMessageChunk } from 'ai'
import { Hono } from 'hono'
import { z } from 'zod'
import { localPool } from '@lovbase/core/platformdb/local'
import { EventsService } from '../src/common/events.service'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { isoIn } from '../src/database/sql'
import { Container } from '../src/di'
import { onError, type HttpEnv } from '../src/http/kit'
import { localPrompt, NAME_TOOL } from '../src/modules/agent/agent.service'
import { AppsService, type AppFile } from '../src/modules/apps/apps.service'
import type { UserCtx } from '../src/modules/auth/access.service'
import { computersRoutes } from '../src/modules/computers/computers.routes'
import { ComputersService } from '../src/modules/computers/computers.service'
import { TurnTranslator, turnEvent, type TurnEvent } from '../src/modules/computers/turn-events'
import type { JobRow } from '../src/modules/jobs/job.types'
import { LimitsService } from '../src/modules/limits/limits.service'
import { RunChunkStore } from '../src/modules/projects/run-chunk.store'
import { WorkspacesService } from '../src/modules/workspaces/workspaces.service'

const pool = localPool(':memory:')
const query = (sql: string, params?: unknown[]) => pool.query(sql, params)
const as = (id: string) => ({ user: { id } }) as UserCtx
const owner = as('owner'), other = as('other')
const cancelled = new Set<string>()
const queried: string[] = []
/** The next batch is taken but its answer never arrives, as when a proxy gives up. */
let loseNextReport = false
/** What the message asks for, which is what the stand-in for Claude Code goes by. */
let message = 'How many rows?'
/** Builds as they were stored, and what a browser says about each, in turn. */
const builds: { path: string; content: string }[][] = []
const visits: { errors: { kind: 'error'; message: string }[] }[] = []
const covers: string[] = []
/** Whose project it is: an account's own workspace has the account's id. */
let workspace = 'owner'
let apps: AppsService
let store: RunChunkStore, computers: ComputersService, server: ReturnType<typeof Bun.serve>, origin: string

const tools = {
  query: {
    description: 'Run SQL', inputSchema: z.object({ sql: z.string() }), readOnly: false,
    execute: async ({ sql }: { sql: string }) => { queried.push(sql); if (sql === 'boom') throw new Error('syntax error'); return { rows: [{ n: 3 }] } },
  },
}

beforeAll(async () => {
  const schema = new SchemaService(pool)
  await schema.ready()
  await query(`INSERT INTO "user"(id,name,email) VALUES('owner','Owner','owner@test.invalid'),('other','Other','other@test.invalid')`)
  const app: Hono<HttpEnv> = new Hono<HttpEnv>().onError(onError)
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: async (req, srv) => {
    const res = await app.fetch(req, srv)
    if (!loseNextReport || !req.url.endsWith('/events')) return res
    loseNextReport = false
    return new Response(null, { status: 502 })
  } })
  origin = `http://127.0.0.1:${server.port}`
  const cfg = ConfigService.of({ BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: 'test-secret', SANDBOX_INTERNAL_TOKEN: 'test-only',
    SANDBOX_BUCKET: 'apps', S3_ENDPOINT: 'http://s3.invalid', S3_ACCESS_KEY_ID: 'x', S3_SECRET_ACCESS_KEY: 'x' })
  await query(`INSERT INTO lb_projects(id,name,workspace_id,ir) VALUES('p','Project','owner','{}')`)
  apps = new AppsService(pool, schema, new LimitsService(pool, cfg, schema))
  store = new RunChunkStore(cfg)
  const jobs = { get: async (id: string) => ({ id, input: { messages: [] } }), cancelRequested: async (id: string) => cancelled.has(id) }
  const agent = {
    localBrief: async () => ({ system: 'Be brief.', content: [{ type: 'text', text: message }] }),
    localTools: async () => tools,
  }
  computers = new ComputersService(pool, schema, cfg, new EventsService(), jobs as any, store, agent as any,
    { get: async (id: string) => ({ id, workspace_id: workspace, ir: { entities: [] } }), ensureApiToken: async (p: object) => ({ ...p, api_token: 'app-token' }) } as any,
    apps, {
      storeBuild: async (_: string, body: ReadableStream) => { builds.push((await new Response(body).json() as any).files); return {} },
      checkBuild: async (url: string) => { expect(url).toMatch(/^https:\/\/snap-/); return visits.shift() ?? { errors: [] } },
    } as any, { rehydrate: async (m: unknown) => m } as any, new WorkspacesService(pool, schema), { capture: async (_: string, id: string) => { covers.push(id) } } as any)
  app.route('/api/computers', computersRoutes(new Container().provide(ComputersService, () => computers)))
})
afterAll(async () => { await server.stop(true); await pool.end() })

const codeOf = (command: string) => command.split(' ').at(-1)!
const connect = async (ctx = owner, name = 'Studio', previous?: string) =>
  computers.pair(codeOf((await computers.createCode(ctx)).command), name, 'Claude Code 2.1', previous)
const send = (method: string, path: string, token: string | undefined, body?: unknown) => fetch(`${origin}/api/computers${path}`, {
  method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
})
const post = (path: string, token: string | undefined, body: unknown) => send('POST', path, token, body)
const hello = { protocol: 2 }
let n = 0
async function newApp(files?: AppFile[]) {
  const id = `a${++n}`
  await query('INSERT INTO lb_apps(id,project_id,name) VALUES($1,$2,$3)', [id, 'p', 'App'])
  if (files) await apps.saveSnapshot(id, files)
  return id
}
const textFiles = async (appId: string) => Object.fromEntries(((await apps.loadSnapshot(appId)) ?? []).map((f) => [f.path, f.content]))
function offer(computerId: string, signal = new AbortController().signal, appId = 'a') {
  const job = { id: `job-${++n}`, run_id: `run-${n}`, user_id: 'owner', project_id: 'p', app_id: appId, input: { computerId, messages: [] } } as unknown as JobRow
  const chunks: UIMessageChunk[] = []
  const done = (async () => { for await (const chunk of computers.open(job, signal) as any) chunks.push(chunk) })()
  return { job, chunks, done }
}
const kinds = (chunks: UIMessageChunk[]) => chunks.map((c) => c.type)

describe('connecting a computer', () => {
  test('a code connects one computer, once, and only while it is fresh', async () => {
    const { command } = await computers.createCode(owner)
    expect(command).toStartWith(`curl -fsSL ${origin}/connect.mjs | node`)
    const first = await computers.pair(codeOf(command), 'Laptop', 'Claude Code 2.1')
    await expect(computers.pair(codeOf(command), 'Thief', 'x')).rejects.toThrow('already used')
    const stale = codeOf((await computers.createCode(owner)).command)
    await query('UPDATE lb_computer_codes SET expires_at=$1', [isoIn(-1000)])
    await expect(computers.pair(stale, 'Late', 'x')).rejects.toThrow('expired')
    expect((await computers.list(owner)).filter((c) => c.name === 'Laptop')).toMatchObject([{ id: first.id, online: true }])
    // Neither the code nor the token is kept in a form that could be used again.
    expect(JSON.stringify((await query('SELECT * FROM lb_computers')).rows)).not.toContain(first.token)
  })

  test('connecting again keeps one entry and retires the old token, but never crosses accounts', async () => {
    const first = await connect(owner, 'Desk')
    const again = await connect(owner, 'Desk 2', first.token)
    expect(again.id).toBe(first.id)
    await expect(computers.authenticate(first.token)).rejects.toThrow()
    const theirs = await connect(other, 'Desk 2', again.token)
    expect(theirs.id).not.toBe(first.id)
    expect((await computers.authenticate(again.token)).user_id).toBe('owner')
  })

  test('a computer is ready only for its owner, while it is polling, until it is disconnected', async () => {
    const { id, token } = await connect()
    expect(await computers.ready('owner', id)).toBe(true)
    expect(await computers.ready('other', id)).toBe(false)
    await query('UPDATE lb_computers SET last_seen_at=$2 WHERE id=$1', [id, isoIn(-61_000)])
    expect(await computers.ready('owner', id)).toBe(false)
    expect((await post('/hello', token, hello)).status).toBe(200)
    expect(await computers.ready('owner', id)).toBe(true)
    await computers.disconnect(other, id)
    expect((await post('/hello', token, hello)).status).toBe(200)
    await computers.disconnect(owner, id)
    expect((await post('/hello', token, hello)).status).toBe(401)
    expect((await computers.list(owner)).some((c) => c.id === id)).toBe(false)
  })

  test('requests without a valid token or body are refused', async () => {
    expect((await post('/next', undefined, hello)).status).toBe(401)
    expect((await post('/mcp', 'lb_local.run-1.forged', {})).status).toBe(401)
    expect((await post('/pair', undefined, { code: 'x' })).status).toBe(400)
    // A connector from before apps were built on the computer is asked to start again.
    const { token } = await connect()
    expect((await post('/next', token, {})).status).toBe(401)
  })
})

describe('a turn on a computer', () => {
  test('is claimed by its own computer, works through MCP, and streams back as a normal turn', async () => {
    const mine = await connect(owner, 'Mine'), elsewhere = await connect(owner, 'Elsewhere')
    const turn = offer(mine.id)
    const brief = await (await post('/next', mine.token, hello)).json() as any
    expect(brief).toMatchObject({ runId: turn.job.run_id, system: 'Be brief.', content: [{ text: 'How many rows?' }] })
    // Another computer can neither report on this run nor learn that it exists.
    expect(await (await post(`/runs/${brief.runId}/events`, elsewhere.token, { seq: 0, events: [{ t: 'text', d: 'forged' }] })).json()).toEqual({ stop: true })

    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(brief.mcp.url), { requestInit: { headers: { Authorization: `Bearer ${brief.mcp.token}` } } }))
    expect((await client.listTools()).tools).toMatchObject([{ name: 'query', annotations: { readOnlyHint: false }, inputSchema: { required: ['sql'] } }])
    expect(await client.callTool({ name: 'query', arguments: { sql: 'SELECT 1' } })).toMatchObject({ content: [{ text: '{"rows":[{"n":3}]}' }] })
    expect(await client.callTool({ name: 'query', arguments: { sql: 'boom' } })).toMatchObject({ isError: true, content: [{ text: 'syntax error' }] })
    expect(await client.callTool({ name: 'query', arguments: {} })).toMatchObject({ isError: true })
    expect(await client.callTool({ name: 'edit_app', arguments: {} })).toMatchObject({ isError: true })

    const report = async (seq: number, events: TurnEvent[]) => (await post(`/runs/${brief.runId}/events`, mine.token, { seq, events })).json()
    const first: TurnEvent[] = [{ t: 'text', d: 'Looking. ' }, { t: 'call', id: 'c1', name: 'query', input: { sql: 'SELECT 1' } }]
    expect(await report(0, first)).toMatchObject({ stop: false })
    expect(await report(0, first)).toMatchObject({ stop: false }) // Sent again after a lost answer.
    await report(1, [{ t: 'result', id: 'c1', output: { rows: [] } }, { t: 'text', d: 'Three.' }, { t: 'end', model: 'claude', in: 10, out: 2 }])
    await turn.done
    expect(kinds(turn.chunks)).toEqual(['start', 'start-step', 'text-start', 'text-delta', 'text-end', 'tool-input-start', 'tool-input-available', 'tool-output-available', 'text-start', 'text-delta', 'text-end', 'finish-step', 'finish'])
    expect(turn.chunks.at(-1)).toMatchObject({ messageMetadata: { model: 'claude', inTokens: 10, outTokens: 2 } })
    // The run's token ends with the run.
    await expect(client.listTools()).rejects.toThrow()
    expect(await store.available(`${brief.runId}:computer`)).toBe(false)
  })

  test('stopping it tells the connector to stop, and disconnecting mid-turn ends it', async () => {
    const { id, token } = await connect()
    const abort = new AbortController()
    const stopped = offer(id, abort.signal)
    await post('/next', token, hello)
    cancelled.add(stopped.job.id)
    expect(await (await post(`/runs/${stopped.job.run_id}/events`, token, { seq: 0, events: [] })).json()).toMatchObject({ stop: true })
    abort.abort()
    await post(`/runs/${stopped.job.run_id}/events`, token, { seq: 0, events: [{ t: 'end' }] })
    await stopped.done
    expect(stopped.chunks.at(-1)?.type).toBe('abort')

    const lost = offer(id)
    await post('/next', token, hello)
    await computers.disconnect(owner, id)
    await lost.done
    expect(lost.chunks.at(-1)).toEqual({ type: 'error', errorText: 'computer_lost' })
  }, 15_000)
})

describe('the app on the computer', () => {
  const page = { path: 'index.html', content: '<html></html>' }, manifest = { path: 'package.json', content: '{}' }
  /** A run claimed by a computer, and the requests its connector makes. */
  async function claimed(files?: AppFile[], signal?: AbortSignal) {
    const { token } = await connect(), appId = await newApp(files)
    const turn = offer((await computers.authenticate(token)).id, signal, appId), run = `/runs/${turn.job.run_id}`
    await post('/next', token, hello)
    return {
      ...turn, appId, token, run,
      source: async () => (await send('GET', `${run}/source`, token)).json() as Promise<any>,
      save: (version: number, changed: AppFile[], deleted: string[] = []) => send('PUT', `${run}/source`, token, { version, changed, deleted }),
      build: (version: number, check = 0) => send('PUT', `${run}/build?version=${version}&check=${check}`, token, { files: [page] }),
      end: async () => { await post(`${run}/events`, token, { seq: 0, events: [{ t: 'end' }] }); await turn.done },
    }
  }

  test('starts from the blank app, with what it takes to run it and to build it for its address', async () => {
    const run = await claimed()
    const source = await run.source()
    expect(source).toMatchObject({ version: 0, base: `/api/snap/${run.appId}/`, unbuilt: false,
      env: { VITE_LOVBASE_URL: origin, VITE_LOVBASE_WORKSPACE: 'p', VITE_LOVBASE_TOKEN: 'app-token' } })
    const locked = source.files.filter((f: any) => f.locked).map((f: any) => f.path)
    expect(locked).toContain('src/lib/lovbase.ts')
    expect(locked).not.toContain('src/App.tsx')
    await run.end()
  })

  test('takes changes to the version it has, never to a newer one or to files that are not its own', async () => {
    const run = await claimed([page, manifest, { path: 'src/App.tsx', content: 'one' }, { path: 'src/old.ts', content: 'old' }, { path: 'src/lib/lovbase.ts', content: 'ours' }])
    const { version } = await run.source()
    const saved = await run.save(version, [{ path: 'src/App.tsx', content: 'two' }, { path: 'src/lib/lovbase.ts', content: 'theirs' }, { path: '../out.ts', content: 'x' }, { path: '.env', content: 'x' }], ['src/old.ts'])
    expect(await saved.json()).toEqual({ version: version + 1 })
    expect(await textFiles(run.appId)).toEqual({ 'index.html': page.content, 'package.json': '{}', 'src/App.tsx': 'two', 'src/lib/lovbase.ts': 'ours' })
    // Whatever a container still has is older now.
    expect(await apps.containerStale(run.appId)).toBe(true)

    expect((await run.save(version, [{ path: 'src/App.tsx', content: 'three' }])).status).toBe(409)
    expect((await run.build(version)).status).toBe(409)
    expect((await run.save(version + 1, [], ['package.json'])).ok).toBe(false)
    expect((await textFiles(run.appId))['src/App.tsx']).toBe('two')

    const elsewhere = await connect(owner, 'Elsewhere')
    expect((await send('GET', `${run.run}/source`, elsewhere.token)).status).toBe(404)
    // Nor for someone who has left the workspace since.
    workspace = 'other'
    try { expect((await run.save(version + 1, [{ path: 'src/App.tsx', content: 'gone' }])).status).toBe(404) } finally { workspace = 'owner' }
    await run.end()
    expect((await run.save(version + 1, [{ path: 'src/App.tsx', content: 'late' }])).status).toBe(404)
  })

  test('a build is shown at once, and opened in a browser when asked', async () => {
    const run = await claimed([page, manifest])
    const { version, unbuilt } = await run.source()
    expect(unbuilt).toBe(true)
    visits.push({ errors: [{ kind: 'error', message: 'boom' }] })
    expect(await (await run.build(version, 1)).json()).toEqual({ errors: [{ kind: 'error', message: 'boom' }] })
    expect(await apps.versions(run.appId)).toMatchObject({ sourceVersion: version, snapshotVersion: version })
    expect((await run.source()).unbuilt).toBe(false)
    await computers.finishBuild('p', run.appId)
    expect(covers).toContain(run.appId)

    // Saved but not built: there is no picture to take of it.
    await run.save(version, [{ path: 'src/App.tsx', content: 'broken' }])
    await computers.finishBuild('p', run.appId)
    expect((await apps.findById(run.appId))!.runtime_state).toBe('snapshot_failed')
    expect(covers.filter((id) => id === run.appId)).toHaveLength(1)
    await run.end()
  })

  test('a stopped turn stays open until the computer has sent what it did', async () => {
    const abort = new AbortController(), run = await claimed([page, manifest], abort.signal)
    let over = false
    void run.done.then(() => { over = true })
    abort.abort()
    for (let i = 0; i < 50 && !run.chunks.some((c) => c.type === 'abort'); i++) await Bun.sleep(20)
    for (let i = 0; i < 50 && !(await (await post(`${run.run}/events`, run.token, { seq: 0, events: [] })).json() as any).stop; i++) await Bun.sleep(20)
    expect((await run.save((await run.source()).version, [{ path: 'src/App.tsx', content: 'half' }])).status).toBe(200)
    expect(over).toBe(false)
    await run.end()
    expect(run.chunks.at(-1)?.type).toBe('abort')
    expect((await textFiles(run.appId))['src/App.tsx']).toBe('half')
  })
})

describe('turn events', () => {
  test('hides housekeeping, ends at a question, and closes what never finished', () => {
    const t = new TurnTranslator(new Set([NAME_TOOL]))
    expect(t.push({ t: 'call', id: 'n', name: NAME_TOOL, input: {} })).toEqual([])
    expect(t.push({ t: 'result', id: 'n', output: {} })).toEqual([])
    expect(kinds(t.push({ t: 'calling', id: 'half', name: 'query' }))).toEqual(['tool-input-start'])
    t.push({ t: 'call', id: 'q', name: 'ask_user', input: { question: '?' } })
    expect(kinds(t.push({ t: 'result', id: 'q', output: { asked: true } }))).toEqual(['tool-output-available', 'tool-input-available', 'tool-output-error', 'finish-step', 'finish'])
    expect(t.push({ t: 'text', d: 'more' })).toEqual([])
  })

  test('refuses tool names that are not ours', () => {
    expect(turnEvent.safeParse({ t: 'call', id: '1', name: 'mcp__other__x-y', input: {} }).success).toBe(false)
  })
})

test('the prompt carries earlier turns as text and the new message whole, with its images', () => {
  const messages = [
    { id: '1', role: 'user', parts: [{ type: 'text', text: 'Make a CRM' }] },
    { id: '2', role: 'assistant', parts: [{ type: 'tool-query', toolCallId: 'x', state: 'output-available', input: { sql: 'CREATE' }, output: { ok: true } }, { type: 'text', text: 'Done.' }] },
    { id: '3', role: 'user', parts: [{ type: 'text', text: 'Match this' }, { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }] },
  ] as unknown as UIMessage[]
  const prompt = localPrompt(messages) as any[]
  expect(prompt[0].text).toContain('User:\nMake a CRM\n\nYou:\n[query {"sql":"CREATE"} → {"ok":true}]\nDone.')
  expect(prompt.slice(1)).toEqual([{ type: 'text', text: 'Match this' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }])
  expect(localPrompt(messages.slice(0, 1))).toEqual([{ type: 'text', text: 'Make a CRM' }])
})

/**
 * A home folder with what the connector looks for already in it: a `claude` and a sandbox that only
 * play their parts. That commands really are confined is the job of Anthropic's sandbox, and the
 * connector checks it on every start; the stand-in refuses the two things that check tries.
 */
function connectorHome() {
  const home = mkdtempSync(join(tmpdir(), 'lb-connector-'))
  const put = (path: string, content: string) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), content) }
  const connector = readFileSync(join(import.meta.dir, '../../app/public/connect.mjs'), 'utf8')
  const versions = [...connector.match(/const PACKAGES = \{(.*)\}/)![1]!.matchAll(/: '([\d.]+)'/g)].map((m) => m[1]).join('-')
  put(`.lovbase/tools/${versions}/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js`, `
const fs = require('fs'), args = process.argv.slice(process.argv.indexOf('--') + 1), command = args.join(' ')
fs.appendFileSync(${JSON.stringify(join(home, 'commands'))}, command + '\\n')
if (command === 'bun install') fs.mkdirSync('node_modules', { recursive: true })
else if (command.startsWith('bun run build')) {
  const app = fs.readFileSync('src/App.tsx', 'utf8')
  if (app === 'does not build') { console.error('Unexpected token'); process.exit(1) }
  fs.mkdirSync('dist/assets', { recursive: true })
  fs.writeFileSync('dist/index.html', app)
} else if (command !== 'bun run check') process.exit(1)`)
  // Speaks Claude Code's stream-json, one answer for each message on its stdin.
  put('claude', `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit() }
const fs = require('fs'), args = process.argv.slice(2), after = (flag) => fs.readFileSync(args[args.indexOf(flag) + 1], 'utf8')
const seen = { args, cwd: process.cwd(), nested: process.env.CLAUDECODE ?? null, secret: process.env.MY_SECRET ?? null, env: fs.readFileSync('.env', 'utf8'),
  system: after('--system-prompt-file'), settings: JSON.parse(after('--settings')), asked: [] }
const say = (value) => console.log(JSON.stringify(value))
const use = (id, name, input, output) => {
  say({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id, name } } })
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: output }] }] } })
}
const work = {
  async 'How many rows?'() { use('t0', 'WebFetch', {}, ''); use('t1', 'mcp__lovbase__query', { sql: 'SELECT 1' }, '{"rows":[{"n":3}]}'); await new Promise((r) => setTimeout(r, 600)) },
  async 'Build it'() {
    fs.writeFileSync('src/App.tsx', 'does not build')
    // None of these are the app's source.
    fs.symlinkSync(${JSON.stringify(join(home, 'private'))}, 'src/link.ts')
    fs.mkdirSync('.claude'); fs.writeFileSync('.claude/notes', 'x')
    fs.writeFileSync('src/lib/lovbase.ts', 'mine now')
    use('e1', 'Edit', { file_path: seen.cwd + '/src/App.tsx', old_string: 'a', new_string: 'b' }, 'ok')
  },
  async 'Edit both'() {
    fs.writeFileSync('src/here.ts', 'here')
    for (let i = 0; i < 100 && !fs.existsSync('src/there.ts'); i++) await new Promise((r) => setTimeout(r, 50))
  },
}
const rl = require('readline').createInterface({ input: process.stdin })
say({ type: 'system', subtype: 'init', model: 'claude-test' })
rl.on('line', async (line) => {
  const { content } = JSON.parse(line).message, text = content[0].text
  seen.asked.push(content)
  fs.writeFileSync(${JSON.stringify(join(home, 'seen.json'))}, JSON.stringify(seen))
  if (work[text]) await work[text]()
  else fs.writeFileSync('src/App.tsx', text.includes('does not build') ? 'throws' : 'works')
  say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer ' + seen.asked.length + '.' } } })
  say({ type: 'result', is_error: false, usage: { input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 3 } })
})
`)
  chmodSync(join(home, 'claude'), 0o755)
  put('private', 'private')
  return {
    home,
    seen: () => JSON.parse(readFileSync(join(home, 'seen.json'), 'utf8')),
    commands: () => readFileSync(join(home, 'commands'), 'utf8').trim().split('\n'),
    start: (...args: string[]) => Bun.spawn(['node', join(import.meta.dir, '../../app/public/connect.mjs'), origin, ...args], {
      env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, CLAUDECODE: '1', MY_SECRET: 'x', ANTHROPIC_API_KEY: 'test-key' }, stdout: 'pipe', stderr: 'pipe',
    }),
    remove: () => rmSync(home, { recursive: true, force: true }),
  }
}
async function online() {
  for (let i = 0; i < 200; i++) {
    const found = (await computers.list(owner)).find((c) => c.agent === 'Claude Code 9.9.9')
    if (found) return found
    await Bun.sleep(50)
  }
  throw new Error('The connector never connected')
}
const newCode = async () => codeOf((await computers.createCode(owner)).command)
const said = (chunks: UIMessageChunk[]) => chunks.map((c) => (c.type === 'text-delta' ? c.delta : '')).join('')

test('the connector pairs, runs Claude Code confined to the app, and reports its answer', async () => {
  const at = connectorHome(), code = await newCode()
  const child = at.start(code)
  try {
    const computer = await online()
    message = 'How many rows?'
    loseNextReport = true
    const appId = await newApp(), turn = offer(computer.id, undefined, appId)
    await turn.done
    expect(loseNextReport).toBe(false)
    expect(turn.chunks).toContainEqual({ type: 'tool-output-available', toolCallId: 't1', output: { rows: [{ n: 3 }] } })
    // The install and the query; a tool the chat does not know stays out of it.
    expect(turn.chunks.filter((c) => c.type === 'tool-input-start')).toHaveLength(2)
    expect(said(turn.chunks)).toBe('Answer 1.')
    expect(turn.chunks.at(-1)).toMatchObject({ type: 'finish', messageMetadata: { model: 'claude-test', inTokens: 12, outTokens: 3 } })
    // An answer that changed nothing saves nothing.
    expect(await apps.versions(appId)).toMatchObject({ sourceVersion: 0, snapshotVersion: 0 })

    const seen = at.seen()
    expect(seen).toMatchObject({ nested: null, secret: null, system: 'Be brief.', asked: [[{ type: 'text', text: 'How many rows?' }]] })
    expect(seen.cwd).toEndWith(`/.lovbase/projects/${appId}/app`)
    expect(seen.env).toContain('VITE_LOVBASE_TOKEN=app-token')
    expect(seen.settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
      filesystem: { allowWrite: [seen.cwd, seen.cwd.replace(/app$/, 'cache')] }, credentials: { envVars: expect.arrayContaining([{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }]) } })
    expect(seen.settings.sandbox.filesystem.denyRead[0]).toEndWith(at.home)
    expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('Read,Edit,Write,Glob,Grep,Bash')
    expect(seen.args[seen.args.indexOf('--setting-sources') + 1]).toBe('')
    expect(seen.args).toContain('--strict-mcp-config')
    expect(seen.args.join(' ')).not.toContain('lb_local')
    expect(statSync(join(at.home, '.lovbase/computers.json')).mode & 0o777).toBe(0o600)
  } finally { child.kill(); await child.exited }

  // The same command again: the code is spent, the connection is not.
  const again = at.start(code)
  try {
    const reader = again.stdout.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('Connected to')
    // Disconnected in Lovbase, it stops by itself and forgets its token.
    for (const c of await computers.list(owner)) await computers.disconnect(owner, c.id)
    expect(await again.exited).toBe(1)
    expect(readFileSync(join(at.home, '.lovbase/computers.json'), 'utf8')).toBe('{}')
  } finally { again.kill(); at.remove() }
}, 40_000)

test('the connector builds what was made, has failures repaired, and merges with changes made in Lovbase', async () => {
  const at = connectorHome(), child = at.start(await newCode())
  try {
    const computer = await online(), appId = await newApp()
    message = 'Build it'
    builds.length = 0
    visits.push({ errors: [{ kind: 'error', message: 'x is undefined' }] })
    const first = offer(computer.id, undefined, appId)
    await first.done
    expect(first.chunks.at(-1)?.type).toBe('finish')
    // It did not build, then it threw, then it worked: one message each, in one session.
    const { asked, cwd } = at.seen()
    expect(asked).toHaveLength(3)
    expect(asked[1][0].text).toContain('Unexpected token')
    expect(asked[2][0].text).toContain('x is undefined')
    expect(said(first.chunks)).toBe('Answer 1.\n\nAnswer 2.\n\nAnswer 3.')
    expect(first.chunks).toContainEqual(expect.objectContaining({ type: 'tool-input-available', toolName: 'edit_app_file', input: { path: 'src/App.tsx', find: 'a', replace: 'b' } }))
    expect(builds.map((files) => files.map((f) => [f.path, atob(f.content)]))).toEqual([[['index.html', 'throws']], [['index.html', 'works']]])
    expect(at.commands()).toContain(`bun run build --base=/api/snap/${appId}/`)
    expect(await apps.versions(appId)).toMatchObject({ sourceVersion: 3, snapshotVersion: 3 })
    const saved = await textFiles(appId)
    expect(saved['src/App.tsx']).toBe('works')
    expect(saved['src/lib/lovbase.ts']).not.toBe('mine now')
    expect(Object.keys(saved).filter((path) => /link|\.claude|\.env$|node_modules|dist/.test(path))).toEqual([])

    // Between the turns one file was changed in Lovbase, and during the next one another was added.
    const change = async (path: string, content: string) => {
      const files = (await apps.loadSnapshot(appId))!.filter((f) => f.path !== path)
      await apps.saveSnapshot(appId, [...files, { path, content }], { elsewhere: true })
    }
    await change('src/App.tsx', 'edited there')
    message = 'Edit both'
    const second = offer(computer.id, undefined, appId)
    for (let i = 0; i < 100 && !existsSync(join(cwd, 'src/here.ts')); i++) await Bun.sleep(50)
    await change('src/there.ts', 'there')
    await second.done
    expect(await textFiles(appId)).toMatchObject({ 'src/App.tsx': 'edited there', 'src/here.ts': 'here', 'src/there.ts': 'there' })
    expect(atob(builds.at(-1)![0]!.content)).toBe('edited there')
    // Nothing new to install, so it was not done again.
    expect(at.commands().filter((c) => c === 'bun install')).toHaveLength(1)
  } finally { child.kill(); await child.exited; at.remove() }
}, 40_000)
