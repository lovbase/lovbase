// Lovbase connector: lets Lovbase chats be answered by the AI installed on this computer.
//
//   curl -fsSL https://lovbase.dev/connect.mjs | node --input-type=module - https://lovbase.dev <code>
//
// It waits for messages you send in Lovbase with "Local computer" chosen, runs Claude Code on each,
// and reports back what it says. Claude Code is started with every built-in tool switched off and
// without your settings, hooks or other MCP servers: it can work on the Lovbase project through
// Lovbase's own tools, and cannot read files or run commands here. Press Ctrl+C to stop.
//
// No dependencies, one file, so that it can be read before it is run.
import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [originArg, code] = process.argv.slice(2)
const MAX_RUNS = 3
const FLUSH_MS = 200
const BEAT_MS = 3_000
const TOOL_PREFIX = 'mcp__lovbase__'

const say = (text) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${text}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const quit = (text) => { console.error(text); process.exit(1) }

let origin
try { origin = new URL(originArg).origin } catch { quit('Copy the command from Lovbase: in the chat box, open the model menu and choose "Connect a computer".') }
if (Number(process.versions.node.split('.')[0]) < 18) quit('This needs Node.js 18 or newer.')

// ── Claude Code ──

/** Variables that tell Claude Code it is inside another session; this one is its own. */
const env = { ...process.env, MAX_MCP_OUTPUT_TOKENS: '100000', MCP_TOOL_TIMEOUT: '600000' }
for (const key of Object.keys(env)) if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_ENTRYPOINT') || key.startsWith('CLAUDE_CODE_SSE')) delete env[key]

function claudeVersion() {
  return new Promise((resolve) => {
    const child = spawn('claude', ['--version'], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('error', () => resolve(null))
    child.on('close', (status) => resolve(status === 0 ? out.trim().split(' ')[0] : null))
  })
}

/** Claude Code's stream, reduced to the events in api/src/modules/computers/turn-events.ts. */
function claudeEvents() {
  let model, ended = false
  const known = new Set()
  const parse = (content) => {
    const text = typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('')
    try { return JSON.parse(text) } catch { return text }
  }
  const tool = (block) => block?.type === 'tool_use' && block.name.startsWith(TOOL_PREFIX)
  return {
    get ended() { return ended },
    read(message) {
      if (message.parent_tool_use_id) return []
      if (message.type === 'system' && message.subtype === 'init') { model = message.model; return [] }
      if (message.type === 'stream_event') {
        const { event } = message
        if (event.type === 'content_block_start' && tool(event.content_block)) {
          known.add(event.content_block.id)
          return [{ t: 'calling', id: event.content_block.id, name: event.content_block.name.slice(TOOL_PREFIX.length) }]
        }
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') return [{ t: 'text', d: event.delta.text }]
        if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') return [{ t: 'think', d: event.delta.thinking }]
        return []
      }
      // Text has already gone out as it was written; what a whole message adds is each call's input.
      if (message.type === 'assistant') return message.message.content.filter(tool).map((block) => {
        known.add(block.id)
        return { t: 'call', id: block.id, name: block.name.slice(TOOL_PREFIX.length), input: block.input }
      })
      if (message.type === 'user' && Array.isArray(message.message.content)) return message.message.content
        .filter((block) => block.type === 'tool_result' && known.has(block.tool_use_id))
        .map((block) => ({ t: 'result', id: block.tool_use_id, output: parse(block.content), ...(block.is_error ? { error: true } : {}) }))
      if (message.type === 'result') {
        ended = true
        if (message.is_error) return [{ t: 'fail', message: `Claude Code: ${message.result || message.errors?.join('; ') || message.subtype}`.slice(0, 4000) }]
        const u = message.usage ?? {}
        return [{ t: 'end', ...(model ? { model } : {}), in: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), out: u.output_tokens ?? 0 }]
      }
      return []
    },
  }
}

/** Starts Claude Code on one turn, in an empty directory of its own. */
async function startClaude(run, dir) {
  // In files rather than arguments: arguments are visible to every process, and limited in length.
  const system = join(dir, 'system.md'), mcp = join(dir, 'mcp.json'), cwd = join(dir, 'empty')
  await Promise.all([
    mkdir(cwd),
    writeFile(system, run.system, { mode: 0o600 }),
    writeFile(mcp, JSON.stringify({ mcpServers: { lovbase: { type: 'http', url: run.mcp.url, headers: { Authorization: `Bearer ${run.mcp.token}` } } } }), { mode: 0o600 }),
  ])
  const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--system-prompt-file', system, '--strict-mcp-config', '--mcp-config', mcp,
    '--tools', '', '--allowedTools', 'mcp__lovbase', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
  ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: run.content.map((part) => part.type === 'image'
    ? { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } } : part) } }) + '\n')
  return child
}

// ── Lovbase ──

let token
class HttpError extends Error { constructor(status, message) { super(message); this.status = status } }
async function post(path, body, timeout = 30_000) {
  const res = await fetch(`${origin}/api/computers${path}`, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  })
  if (res.status === 204) return null
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new HttpError(res.status, data?.error ?? `HTTP ${res.status}`)
  return data
}

const children = new Set()

async function work(run) {
  const dir = await mkdtemp(join(tmpdir(), 'lovbase-'))
  const events = claudeEvents()
  const queue = []
  let seq = 0, stopped = false, closed = false, child
  const started = Date.now()
  try {
    child = await startClaude(run, dir)
    children.add(child)
    let stderr = ''
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000) })
    const exited = new Promise((resolve) => {
      child.on('error', (error) => { queue.push({ t: 'fail', message: `Could not start Claude Code: ${error.message}` }); resolve() })
      child.on('close', resolve)
    })
    const read = (async () => {
      for await (const line of createInterface({ input: child.stdout })) {
        let message
        try { message = JSON.parse(line) } catch { continue }
        queue.push(...events.read(message))
      }
      await exited
      if (!events.ended && !queue.some((e) => e.t === 'fail')) queue.push({ t: 'fail', message: `Claude Code stopped early. ${stderr.trim().split('\n').at(-1) ?? ''}`.trim() })
      closed = true
    })()
    // One batch at a time, sent again exactly as it was until it is taken: batches are numbered, so
    // a repeat is harmless, but only while it is a repeat.
    let beat = 0, failures = 0, batch = []
    while (!stopped && !(closed && !queue.length && !batch.length)) {
      if (!batch.length) batch = queue.splice(0, 500)
      if (!batch.length && Date.now() - beat < BEAT_MS) { await sleep(FLUSH_MS); continue }
      try {
        const { stop } = await post(`/runs/${run.runId}/events`, { seq, events: batch })
        if (batch.length) { batch = []; seq++ }
        stopped = stop
        beat = Date.now(); failures = 0
      } catch (error) {
        if (error.status && error.status < 500 || ++failures > 20) { say(`Stopped: ${error.message}`); stopped = true } else await sleep(1000)
      }
      if (!stopped) await sleep(FLUSH_MS)
    }
    if (stopped) child.kill()
    await read
    say(`${stopped && !events.ended ? 'Stopped' : 'Finished'} after ${Math.round((Date.now() - started) / 1000)}s`)
  } finally {
    child?.kill()
    children.delete(child)
    await rm(dir, { recursive: true, force: true })
  }
}

// ── Running ──

const version = await claudeVersion()
if (!version) quit('Claude Code is not installed here. Install it, run `claude` once to sign in, then run this command again:\n\n  curl -fsSL https://claude.ai/install.sh | bash\n')

const home = join(homedir(), '.lovbase'), file = join(home, 'computers.json')
const saved = await readFile(file, 'utf8').then(JSON.parse, () => ({}))
const save = async () => {
  await mkdir(home, { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify(saved, null, 2), { mode: 0o600 })
  await chmod(file, 0o600)
}
token = saved[origin]?.token
if (code) {
  const name = hostname().replace(/\.(local|lan|home)$/i, '').slice(0, 80) || 'My computer'
  try {
    saved[origin] = await post('/pair', { code, name, agent: `Claude Code ${version}` })
    await save()
    token = saved[origin].token
  } catch (error) {
    // The same command run a second time: its code is spent, but the connection it made still stands.
    if (!token) quit(error.status ? error.message : `Cannot reach ${origin} (${error.message})`)
  }
} else if (!token) quit('This computer is not connected. Copy a new command from Lovbase.')

const stop = () => { for (const child of children) child.kill(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

let greeted = false
const greet = () => {
  if (greeted) return
  greeted = true
  say(`Connected to ${origin} as "${saved[origin].name}", using Claude Code ${version}.`)
  say('Keep this window open and choose this computer in the chat box. Ctrl+C to stop.')
}
// A short first call says whether the saved connection still holds.
let running = 0, wait = 1000
for (;;) {
  if (running >= MAX_RUNS) { await sleep(500); continue }
  try {
    if (!greeted) { await post('/hello', {}); greet() }
    const run = await post('/next', {}, 60_000)
    wait = 1000
    if (!run) continue
    say('Working on a message')
    running++
    void work(run).catch((error) => say(`Failed: ${error.message}`)).finally(() => { running-- })
  } catch (error) {
    if (error.status === 401) {
      delete saved[origin]
      await save()
      quit('This computer is no longer connected. Copy a new command from Lovbase to connect it again.')
    }
    say(`Cannot reach ${origin} (${error.message}); trying again`)
    await sleep(wait)
    wait = Math.min(wait * 2, 30_000)
  }
}
