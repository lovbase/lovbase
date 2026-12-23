import { WorkspacesService } from '../src/modules/workspaces/workspaces.service'
import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import type { UserCtx } from '../src/modules/auth/access.service'
import { computersRoutes } from '../src/modules/computers/computers.routes'
import { ComputersService } from '../src/modules/computers/computers.service'
import { TurnTranslator, turnEvent, type TurnEvent } from '../src/modules/computers/turn-events'
import type { JobRow } from '../src/modules/jobs/job.types'
import { RunChunkStore } from '../src/modules/projects/run-chunk.store'

const pool = localPool(':memory:')
const query = (sql: string, params?: unknown[]) => pool.query(sql, params)
const as = (id: string) => ({ user: { id } }) as UserCtx
const owner = as('owner'), other = as('other')
const cancelled = new Set<string>()
const queried: string[] = []
/** The next batch is taken but its answer never arrives, as when a proxy gives up. */
let loseNextReport = false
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
  const cfg = ConfigService.of({ BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: 'test-secret' })
  store = new RunChunkStore(cfg)
  const jobs = { get: async (id: string) => ({ id, input: { messages: [] } }), cancelRequested: async (id: string) => cancelled.has(id) }
  const agent = {
    localBrief: async () => ({ system: 'Be brief.', content: [{ type: 'text', text: 'How many rows?' }] }),
    localTools: async () => tools,
  }
  computers = new ComputersService(pool, schema, cfg, new EventsService(), jobs as any, store, agent as any,
    { get: async (id: string) => ({ id, workspace_id: 'owner' }) } as any, {} as any, { configured: false } as any, { rehydrate: async (m: unknown) => m } as any, new WorkspacesService(pool, schema))
  app.route('/api/computers', computersRoutes(new Container().provide(ComputersService, () => computers)))
})
afterAll(async () => { await server.stop(true); await pool.end() })

const codeOf = (command: string) => command.split(' ').at(-1)!
const connect = async (ctx = owner, name = 'Studio', previous?: string) =>
  computers.pair(codeOf((await computers.createCode(ctx)).command), name, 'Claude Code 2.1', previous)
const post = (path: string, token: string | undefined, body: unknown) => fetch(`${origin}/api/computers${path}`, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
})
let n = 0
function offer(computerId: string, signal = new AbortController().signal) {
  const job = { id: `job-${++n}`, run_id: `run-${n}`, user_id: 'owner', project_id: 'p', app_id: 'a', input: { computerId, messages: [] } } as unknown as JobRow
  const chunks: UIMessageChunk[] = []
  const done = (async () => { for await (const chunk of computers.open(job, 1, signal) as any) chunks.push(chunk) })()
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
    expect((await post('/hello', token, {})).status).toBe(200)
    expect(await computers.ready('owner', id)).toBe(true)
    await computers.disconnect(other, id)
    expect((await post('/hello', token, {})).status).toBe(200)
    await computers.disconnect(owner, id)
    expect((await post('/hello', token, {})).status).toBe(401)
    expect((await computers.list(owner)).some((c) => c.id === id)).toBe(false)
  })

  test('requests without a valid token or body are refused', async () => {
    expect((await post('/next', undefined, {})).status).toBe(401)
    expect((await post('/mcp', 'lb_local.run-1.forged', {})).status).toBe(401)
    expect((await post('/pair', undefined, { code: 'x' })).status).toBe(400)
  })
})

describe('a turn on a computer', () => {
  test('is claimed by its own computer, works through MCP, and streams back as a normal turn', async () => {
    const mine = await connect(owner, 'Mine'), elsewhere = await connect(owner, 'Elsewhere')
    const turn = offer(mine.id)
    const brief = await (await post('/next', mine.token, {})).json() as any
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
    expect(await report(0, first)).toEqual({ stop: false })
    expect(await report(0, first)).toEqual({ stop: false }) // Sent again after a lost answer.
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
    await post('/next', token, {})
    cancelled.add(stopped.job.id)
    expect(await (await post(`/runs/${stopped.job.run_id}/events`, token, { seq: 0, events: [] })).json()).toEqual({ stop: true })
    abort.abort()
    await stopped.done
    expect(stopped.chunks.at(-1)?.type).toBe('abort')

    const lost = offer(id)
    await post('/next', token, {})
    await computers.disconnect(owner, id)
    await lost.done
    expect(lost.chunks.at(-1)).toEqual({ type: 'error', errorText: 'computer_lost' })
  }, 15_000)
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

test('the connector pairs, runs Claude Code without local powers, and reports its answer', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lb-connector-'))
  // Stands in for Claude Code: notes how it was started, then speaks its stream-json.
  const line = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))})`
  const call = { type: 'tool_use', id: 't1', name: 'mcp__lovbase__query', input: { sql: 'SELECT 1' } }
  writeFileSync(join(home, 'claude'), `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit() }
const fs = require('fs'), args = process.argv.slice(2), after = (flag) => args[args.indexOf(flag) + 1]
fs.writeFileSync(${JSON.stringify(join(home, 'seen.json'))}, JSON.stringify({ args, cwd: fs.readdirSync('.'), nested: process.env.CLAUDECODE ?? null,
  system: fs.readFileSync(after('--system-prompt-file'), 'utf8'), stdin: fs.readFileSync(0, 'utf8') }))
${line({ type: 'system', subtype: 'init', model: 'claude-test' })}
${line({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 't0', name: 'Bash' } } })}
${line({ type: 'stream_event', event: { type: 'content_block_start', content_block: call } })}
${line({ type: 'assistant', message: { content: [call] } })}
${line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '{"rows":[{"n":3}]}' }] }] } })}
setTimeout(() => {
${line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Three rows.' } } })}
${line({ type: 'result', is_error: false, usage: { input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 3 } })}
}, 600)
`)
  chmodSync(join(home, 'claude'), 0o755)
  const start = (...args: string[]) => Bun.spawn(['node', join(import.meta.dir, '../../app/public/connect.mjs'), origin, ...args], {
    env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, CLAUDECODE: '1' }, stdout: 'pipe', stderr: 'pipe',
  })
  const online = async (not?: string) => {
    for (let i = 0; i < 100; i++) {
      const found = (await computers.list(owner)).find((c) => c.agent === 'Claude Code 9.9.9' && c.id !== not)
      if (found) return found
      await Bun.sleep(50)
    }
    throw new Error('The connector never connected')
  }
  const code = codeOf((await computers.createCode(owner)).command)
  const child = start(code)
  try {
    const computer = await online()
    loseNextReport = true
    const turn = offer(computer.id)
    await turn.done
    expect(loseNextReport).toBe(false)
    expect(turn.chunks).toContainEqual({ type: 'tool-output-available', toolCallId: 't1', output: { rows: [{ n: 3 }] } })
    expect(turn.chunks.filter((c) => c.type === 'tool-input-start')).toHaveLength(1)
    expect(turn.chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Three rows.' }))
    expect(turn.chunks.at(-1)).toMatchObject({ type: 'finish', messageMetadata: { model: 'claude-test', inTokens: 12, outTokens: 3 } })

    const seen = JSON.parse(readFileSync(join(home, 'seen.json'), 'utf8'))
    expect(seen).toMatchObject({ cwd: [], nested: null, system: 'Be brief.' })
    expect(JSON.parse(seen.stdin).message.content).toEqual([{ type: 'text', text: 'How many rows?' }])
    expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('')
    expect(seen.args[seen.args.indexOf('--setting-sources') + 1]).toBe('')
    expect(seen.args).toContain('--strict-mcp-config')
    expect(seen.args.join(' ')).not.toContain('lb_local')
    expect(statSync(join(home, '.lovbase/computers.json')).mode & 0o777).toBe(0o600)
  } finally { child.kill(); await child.exited }

  // The same command again: the code is spent, the connection is not.
  const again = start(code)
  try {
    const reader = again.stdout.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('Connected to')
    // Disconnected in Lovbase, it stops by itself and forgets its token.
    for (const c of await computers.list(owner)) await computers.disconnect(owner, c.id)
    expect(await again.exited).toBe(1)
    expect(readFileSync(join(home, '.lovbase/computers.json'), 'utf8')).toBe('{}')
  } finally { again.kill(); rmSync(home, { recursive: true, force: true }) }
}, 40_000)
