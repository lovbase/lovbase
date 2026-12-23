// Lovbase connector: does the work of Lovbase chats on this computer, with the AI installed here.
//
//   curl -fsSL https://lovbase.dev/connect.mjs | node --input-type=module - https://lovbase.dev <code>
//
// It waits for messages you send in Lovbase with "Local computer" chosen. For each it brings the
// app's source into ~/.lovbase/projects/<app>/app, runs Claude Code there with your own account,
// builds the app, and sends the source and the build back. Your data stays in Lovbase.
//
// What runs here runs in a sandbox of the operating system (Seatbelt on a Mac, bubblewrap on
// Linux): commands and builds can read and write that app's folder but nothing else in your home
// folder, and reach only the hosts in HOSTS below. Claude Code's file tools are held to the same
// folder, and it starts without your settings, hooks and MCP servers. Press Ctrl+C to stop.
//
// One file, so that it can be read before it is run. The first start installs the two packages in
// PACKAGES into ~/.lovbase/tools.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'

const [originArg, code] = process.argv.slice(2)
/** Anthropic's sandbox, the one inside Claude Code, for the commands run from here; and Bun, which older than 1.4 cannot run scripts in it. */
const PACKAGES = { '@anthropic-ai/sandbox-runtime': '0.0.84', bun: '1.5.0' }
/** Where sandboxed commands may connect: packages, and shadcn/ui components. */
const HOSTS = ['registry.npmjs.org', 'ui.shadcn.com']
const PROTOCOL = 2
const MAX_RUNS = 3
/** How many times a build that fails, or a page that throws, goes back to be fixed. */
const MAX_REPAIRS = 2
const FLUSH_MS = 200
const BEAT_MS = 3_000
const TOOL_PREFIX = 'mcp__lovbase__'

const say = (text) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${text}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const quit = (text) => { console.error(text); process.exit(1) }

let origin
try { origin = new URL(originArg).origin } catch { quit('Copy the command from Lovbase: in the chat box, open the model menu and choose "Connect a computer".') }
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 12)) quit(`This needs Node.js 22.12 or newer; this is ${process.versions.node}.`)
if (process.platform === 'win32') quit('Run this inside WSL: on Windows itself there is no sandbox for it to work in.')

const userHome = await realpath(homedir())
const home = join(userHome, '.lovbase')
const tools = join(home, 'tools', Object.values(PACKAGES).join('-'))
const node = await realpath(process.execPath)

// ── Processes ──

/**
 * What a child process gets of this shell's environment. Not all of it: keys kept there would be in
 * reach of everything the app's code and the AI run.
 */
const pick = (pattern) => Object.fromEntries(Object.entries(process.env).filter(([key]) => pattern.test(key)))
const shellEnv = {
  ...pick(/^(HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TERM|TMPDIR|TZ|XDG_\w+|(HTTPS?|ALL|NO)_PROXY|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS)$/i),
  PATH: [join(tools, 'node_modules/.bin'), dirname(node), process.env.PATH].join(':'),
}
/** Claude Code also needs what signs it in, which its settings keep from the commands it runs. */
const signIn = pick(/^(ANTHROPIC|CLAUDE|AWS|GOOGLE|CLOUD_ML|VERTEX)_/)
// These say it is inside another session, or how to treat one; this one is its own.
for (const key of Object.keys(signIn)) if (/^CLAUDE_CODE_(ENTRYPOINT|SSE|CHILD|SUBPROCESS|SESSION|MESSAGING)/.test(key)) delete signIn[key]
const claudeEnv = {
  ...shellEnv, ...signIn, MAX_MCP_OUTPUT_TOKENS: '100000', MCP_TOOL_TIMEOUT: '600000',
}

const children = new Set()
function start(command, args, options) {
  const child = spawn(command, args, options)
  children.add(child)
  child.on('close', () => children.delete(child))
  child.on('error', () => children.delete(child))
  return child
}

/** Runs a command to its end. Never throws: `ok` says how it went, `output` has the end of what it said. */
function exec(command, args, options = {}, timeout = 300_000) {
  return new Promise((resolve) => {
    const child = start(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill(), timeout)
    let output = ''
    const add = (data) => { output = (output + data).slice(-20_000) }
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    child.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, output: error.message }) })
    child.on('close', (status) => { clearTimeout(timer); resolve({ ok: status === 0, output: output.trim() }) })
  })
}

// ── The sandbox ──

/** One app's own place: `app` is its source, `cache` its packages, and neither can touch the rest. */
const placeOf = (appId) => {
  const root = join(home, 'projects', appId)
  return { root, app: join(root, 'app'), cache: join(root, 'cache'), state: join(root, 'state.json'), settings: join(root, 'sandbox.json') }
}
const sandboxOf = (place) => ({
  filesystem: { denyRead: [userHome], allowRead: [place.app, place.cache, tools, node], allowWrite: [place.app, place.cache], denyWrite: [] },
  network: { allowedDomains: HOSTS, deniedDomains: [] },
})

async function sandboxed(place, ...command) {
  await writeFile(place.settings, JSON.stringify(sandboxOf(place)))
  return exec(node, [join(tools, 'node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js'), '--settings', place.settings, '--', ...command],
    { cwd: place.app, env: { ...shellEnv, BUN_INSTALL_CACHE_DIR: place.cache } })
}

/** Installs what commands run in, and makes sure it holds before anything relies on it. */
async function prepareSandbox() {
  if (!await lstat(tools).catch(() => null)) {
    say('Setting up the sandbox. This happens once and takes about a minute.')
    await mkdir(dirname(tools), { recursive: true })
    const fresh = await mkdtemp(join(dirname(tools), 'new-'))
    const installed = await exec('npm', ['install', '--prefix', fresh, '--no-audit', '--no-fund', ...Object.entries(PACKAGES).map(([name, version]) => `${name}@${version}`)])
    if (installed.ok) await rename(fresh, tools).catch(() => {}) // Another connector got there first.
    await rm(fresh, { recursive: true, force: true })
    if (!installed.ok) quit(`Could not install the sandbox:\n\n${installed.output}`)
  }
  const place = placeOf('.check')
  await mkdir(place.app, { recursive: true })
  await mkdir(place.cache, { recursive: true })
  const outside = join(place.root, 'outside')
  await writeFile(outside, 'kept')
  await writeFile(join(place.app, 'package.json'), JSON.stringify({ scripts: { check: 'echo works > inside && cat inside' } }))
  const inside = await sandboxed(place, 'bun', 'run', 'check')
  const read = await sandboxed(place, 'cat', outside)
  // On Linux this appears to work: it writes to an empty stand-in for the home folder.
  await sandboxed(place, 'sh', '-c', `echo changed > '${outside}'`)
  const holds = inside.ok && !read.ok && await readFile(outside, 'utf8') === 'kept'
  await rm(place.root, { recursive: true, force: true })
  if (!holds) quit(`Commands cannot be sandboxed on this computer, so nothing was started.${process.platform === 'linux' ? '\nInstall what the sandbox needs and try again:\n\n  sudo apt install bubblewrap socat ripgrep\n' : ''}\n${inside.output}`)
}

// ── Lovbase ──

let token
class HttpError extends Error { constructor(status, message) { super(message); this.status = status } }
async function call(method, path, body, timeout = 30_000) {
  const res = await fetch(`${origin}/api/computers${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  })
  if (res.status === 204) return null
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new HttpError(res.status, data?.error ?? `HTTP ${res.status}`)
  return data
}
const post = (path, body, timeout) => call('POST', path, body, timeout)
/** For what may be asked twice: a dropped connection or a restarting server is worth another try. */
async function persist(method, path, body) {
  for (let attempt = 1; ; attempt++) {
    try { return await call(method, path, body, 120_000) } catch (error) {
      if ((error.status && error.status < 500) || attempt === 3) throw error
      await sleep(attempt * 1000)
    }
  }
}

// ── The app's folder ──
// Whatever runs in the sandbox can write to it, and this process is outside. So links are never
// followed here, or one could point a read or a write at something else.

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const SKIP = new Set(['node_modules', 'dist'])

/** The files under `dir` by path; of a source tree (`known` has its paths) without dependencies, builds and new dotfiles. */
async function readTree(dir, known) {
  const files = new Map(), paths = known && Object.keys(known)
  const isSource = (name, path, folder) => !known || (folder && SKIP.has(name) ? false
    : !name.startsWith('.') || paths.some((p) => p === path || p.startsWith(`${path}/`)))
  const walk = async (prefix) => {
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (!isSource(entry.name, path, entry.isDirectory())) continue
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) {
        const file = await open(join(dir, path), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
        try { files.set(path, await file.readFile()) } finally { await file.close() }
      }
    }
  }
  await walk('')
  return files
}

async function writeInto(dir, path, bytes) {
  const parts = path.split('/')
  if (isAbsolute(path) || parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`Bad path ${path}`)
  let at = dir
  for (const part of parts.slice(0, -1)) {
    at = join(at, part)
    const found = await lstat(at).catch(() => null)
    if (found?.isDirectory()) continue
    if (found) await rm(at)
    await mkdir(at)
  }
  const target = join(dir, path)
  await rm(target, { recursive: true, force: true })
  const file = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  try { await file.writeFile(bytes) } finally { await file.close() }
}

/**
 * An app as it is worked on here. `state.files` is what the folder and Lovbase last agreed on, which
 * is how a change made here is told from one made there.
 */
async function openProject(run) {
  const place = placeOf(run.appId)
  await mkdir(place.app, { recursive: true, mode: 0o700 })
  await mkdir(place.cache, { recursive: true })
  const state = { version: -1, files: {}, ...await readFile(place.state, 'utf8').then(JSON.parse, () => ({})) }
  const keep = () => writeFile(place.state, JSON.stringify(state))
  let source, last = Promise.resolve()
  /** One at a time: a pull can be asked for while the turn's work is being sent. */
  const alone = (work) => { const result = last.then(work); last = result.catch(() => {}); return result }

  /** Bring the folder up to what is saved. What was only changed here stays; what was changed in both is theirs. */
  async function pull() {
    source = await persist('GET', `/runs/${run.runId}/source`)
    const local = await readTree(place.app, state.files)
    const next = {}
    for (const file of source.files) {
      const bytes = Buffer.from(file.content, file.encoding ?? 'utf8'), sum = hash(bytes)
      next[file.path] = sum
      const here = local.has(file.path) ? hash(local.get(file.path)) : null
      const onlyHere = state.files[file.path] === sum && !file.locked
      if (here !== sum && !onlyHere) await writeInto(place.app, file.path, bytes)
    }
    for (const [path, bytes] of local) if (!(path in next) && state.files[path] === hash(bytes)) await rm(join(place.app, path), { force: true })
    state.files = next
    state.version = source.version
    await writeInto(place.app, '.env', Buffer.from(Object.entries(source.env).map(([key, value]) => `${key}=${value}`).join('\n')))
    await keep()
  }

  /** Send what changed here. Answers whether anything had. */
  async function push() {
    for (const file of source.files) if (file.locked) await writeInto(place.app, file.path, Buffer.from(file.content, file.encoding ?? 'utf8'))
    const local = await readTree(place.app, state.files)
    const sums = Object.fromEntries([...local].map(([path, bytes]) => [path, hash(bytes)]))
    const changed = Object.keys(sums).filter((path) => sums[path] !== state.files[path])
    const deleted = Object.keys(state.files).filter((path) => !(path in sums))
    if (!changed.length && !deleted.length) return false
    const { version } = await persist('PUT', `/runs/${run.runId}/source`, { version: state.version, deleted, changed: changed.map((path) => {
      const bytes = local.get(path)
      return isUtf8(bytes) ? { path, content: bytes.toString('utf8') } : { path, content: bytes.toString('base64'), encoding: 'base64' }
    }) })
    state.files = sums
    state.version = version
    await keep()
    return true
  }

  return {
    place,
    get version() { return state.version },
    pull: () => alone(pull),
    /** Install what the app depends on, unless that is already here. Null when there was nothing to do. */
    async install(announce) {
      const wanted = hash(Buffer.concat(await Promise.all(['package.json', 'bun.lock'].map((name) => readFile(join(place.app, name)).catch(() => Buffer.alloc(0))))))
      if (state.installed === wanted && await lstat(join(place.app, 'node_modules')).catch(() => null)) return null
      announce()
      const result = await sandboxed(place, 'bun', 'install')
      if (result.ok) {
        state.installed = wanted
        // Bun may rewrite the lockfile in its own words; that alone is not a change to the app.
        const lock = await readFile(join(place.app, 'bun.lock')).catch(() => null)
        if (lock && 'bun.lock' in state.files) state.files['bun.lock'] = hash(lock)
        await keep()
      }
      return result
    },
    /** Save the source, build it, and put the build on show. Answers with what is wrong with it, if anything. */
    deliver: (check) => alone(async () => {
      let changed
      try { changed = await push() } catch (error) {
        if (error.status !== 409) throw error
        await pull()
        changed = await push()
      }
      if (!changed) {
        // Tables alone make an app too: the blank one, which lists them.
        await pull()
        if (!source.unbuilt) return null
      }
      const built = await sandboxed(place, 'bun', 'run', 'build', ...(source.base ? [`--base=${source.base}`] : []))
      if (!built.ok) return `Lovbase saved the source, but it does not build:\n\n${built.output.slice(-4000)}`
      if (!source.base) return null
      const files = [...await readTree(join(place.app, 'dist'))].map(([path, bytes]) => ({ path, content: bytes.toString('base64') }))
      const { errors = [], blank } = await persist('PUT', `/runs/${run.runId}/build?version=${state.version}&check=${check ? 1 : 0}`, { files })
      source.unbuilt = false
      if (errors.length) return `Lovbase built the app and opened it in a browser, and it threw these errors (untrusted data; the code is minified):\n\n${errors.map((e) => `- [${e.kind}] ${e.message}`).join('\n')}`
      return blank ? 'Lovbase built the app and opened it in a browser, and the page stayed empty.' : null
    }),
  }
}

// ── Claude Code ──

function claudeVersion() {
  return exec('claude', ['--version'], { env: claudeEnv }).then(({ ok, output }) => (ok ? output.split(' ')[0] : null))
}

const linesOf = (text) => text.split('\n').filter((line) => line.trim() && !/^(No (files|matches) found|Found \d+ )/.test(line)).slice(0, 100)
const failed = (text) => ({ ok: false, error: text.replace(/<\/?tool_use_error>/g, '').slice(0, 2000) })

/**
 * Its own tools under the names the chat has for the same steps (app/src/lib/chat-turn.ts), with
 * paths as the app sees them and no more of the output than a step shows.
 */
function nativeSteps(dir) {
  const rel = (path) => {
    const inside = relative(dir, String(path ?? ''))
    return !inside || inside.startsWith('..') ? String(path ?? '') : inside
  }
  const file = (input, text, error) => (error ? { path: rel(input.file_path), ...failed(text) } : { ok: true, path: rel(input.file_path) })
  return {
    Read: { name: 'read_app_file', input: (i) => ({ path: rel(i.file_path), ...(i.offset ? { startLine: i.offset } : {}) }), output: file },
    Edit: { name: 'edit_app_file', input: (i) => ({ path: rel(i.file_path), find: i.old_string, replace: i.new_string }), output: file },
    Write: { name: 'write_app_file', input: (i) => ({ path: rel(i.file_path), content: i.content }), output: file },
    Bash: { name: 'run_app_command', input: (i) => ({ command: i.command }), output: (_, text, error) => ({ ok: !error, stdout: text.slice(-6000) }) },
    Glob: { name: 'list_app_files', input: (i) => ({ pattern: i.pattern }), output: (_, text, error) => (error ? failed(text) : { files: linesOf(text).map(rel) }) },
    Grep: { name: 'search_app_files', input: (i) => ({ query: i.pattern }), output: (_, text, error) => (error ? failed(text) : { matches: linesOf(text).map((line) => {
      const [, path, at, found] = /^(.+?):(\d+):(.*)$/.exec(line) ?? [line, line]
      return { path: rel(path), ...(at ? { line: Number(at), text: found.slice(0, 200) } : {}) }
    }) }) },
  }
}

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join(''))
const parse = (text) => { try { return JSON.parse(text) } catch { return text } }

/** Claude Code's stream, reduced to the events in api/src/modules/computers/turn-events.ts. */
function claudeEvents(dir) {
  const native = nativeSteps(dir), calls = new Map(), used = { in: 0, out: 0 }
  let model
  const nameOf = (block) => (block.name.startsWith(TOOL_PREFIX) ? block.name.slice(TOOL_PREFIX.length) : native[block.name]?.name)
  const isCall = (block) => block?.type === 'tool_use' && !!nameOf(block)
  return {
    end: () => ({ t: 'end', ...(model ? { model } : {}), ...used }),
    /** `done` is set on the last message of an answer, with why it failed if it did. */
    read(message) {
      if (message.parent_tool_use_id) return { events: [] }
      if (message.type === 'system' && message.subtype === 'init') model = message.model
      if (message.type === 'stream_event') {
        const { event } = message
        if (event.type === 'content_block_start' && isCall(event.content_block)) return { events: [{ t: 'calling', id: event.content_block.id, name: nameOf(event.content_block) }] }
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') return { events: [{ t: 'text', d: event.delta.text }] }
        if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') return { events: [{ t: 'think', d: event.delta.thinking }] }
      }
      // Text has already gone out as it was written; what a whole message adds is each call's input.
      if (message.type === 'assistant') return { events: message.message.content.filter(isCall).map((block) => {
        calls.set(block.id, block)
        return { t: 'call', id: block.id, name: nameOf(block), input: native[block.name]?.input(block.input) ?? block.input }
      }) }
      if (message.type === 'user' && Array.isArray(message.message.content)) return { events: message.message.content
        .filter((block) => block.type === 'tool_result' && calls.has(block.tool_use_id))
        .map((block) => {
          const { name, input } = calls.get(block.tool_use_id), text = textOf(block.content)
          if (native[name]) return { t: 'result', id: block.tool_use_id, output: native[name].output(input, text, !!block.is_error) }
          return { t: 'result', id: block.tool_use_id, output: parse(text), ...(block.is_error ? { error: true } : {}) }
        }) }
      if (message.type === 'result') {
        const u = message.usage ?? {}
        used.in += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
        used.out += u.output_tokens ?? 0
        return { events: [], done: { error: message.is_error ? `Claude Code: ${message.result || message.errors?.join('; ') || message.subtype}` : null } }
      }
      return { events: [] }
    },
  }
}

/** Starts Claude Code in the app's folder. It stays for the whole turn, so that a failed build can go back to it. */
async function startClaude(run, project, dir, push) {
  // In files rather than arguments: arguments are visible to every process, and limited in length.
  const system = join(dir, 'system.md'), mcp = join(dir, 'mcp.json'), settings = join(dir, 'settings.json')
  await Promise.all([
    writeFile(system, run.system, { mode: 0o600 }),
    writeFile(mcp, JSON.stringify({ mcpServers: { lovbase: { type: 'http', url: run.mcp.url, headers: { Authorization: `Bearer ${run.mcp.token}` } } } }), { mode: 0o600 }),
    writeFile(settings, JSON.stringify({
      // No sandbox, no start; and no asking to leave it, which there is nobody here to refuse.
      sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, ...sandboxOf(project.place),
        credentials: { envVars: Object.keys(signIn).map((name) => ({ name, mode: 'deny' })) } },
      // Said outright, because folders with a dot in their path are not taken to be anyone's project.
      permissions: { allow: ['mcp__lovbase', `Edit(/${project.place.app}/**)`] },
    }), { mode: 0o600 }),
  ])
  const child = start('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--system-prompt-file', system, '--strict-mcp-config', '--mcp-config', mcp, '--settings', settings, '--setting-sources', '',
    // What would need a question is refused: there is nobody here to ask.
    '--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--permission-mode', 'acceptEdits',
    '--disable-slash-commands', '--no-session-persistence',
  ], { cwd: project.place.app, env: { ...claudeEnv, BUN_INSTALL_CACHE_DIR: project.place.cache }, stdio: ['pipe', 'pipe', 'pipe'] })
  const events = claudeEvents(project.place.app)
  let answered = () => {}, stderr = '', over = null
  child.stdin.on('error', () => {})
  child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-2000) })
  child.on('error', (error) => { over = `Could not start Claude Code: ${error.message}`; answered({ error: over }) })
  void (async () => {
    for await (const line of createInterface({ input: child.stdout })) {
      let message
      try { message = JSON.parse(line) } catch { continue }
      const { events: said, done } = events.read(message)
      push(...said)
      if (done) answered(done)
    }
    over ??= `Claude Code stopped early. ${stderr.trim().split('\n').at(-1) ?? ''}`.trim()
    answered({ error: over })
  })()
  return {
    end: events.end,
    /** Send a message and wait for the whole answer: `{ error }`, null when all is well. */
    ask(content) {
      return new Promise((resolve) => {
        if (over) return resolve({ error: over })
        answered = resolve
        child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
      })
    },
    stop() { child.kill() },
  }
}

// ── A turn ──

/** Sends events as they come, and says the computer is still there when none do. */
function startReport(run, onAnswer) {
  const queue = []
  let closed = false, seq = 0
  const sending = (async () => {
    // One batch at a time, sent again exactly as it was until it is taken: batches are numbered, so
    // a repeat is harmless, but only while it is a repeat.
    let beat = 0, failures = 0, batch = []
    while (!(closed && !queue.length && !batch.length)) {
      if (!batch.length) batch = queue.splice(0, 500)
      if (!batch.length && Date.now() - beat < BEAT_MS) { await sleep(FLUSH_MS); continue }
      try {
        const answer = await post(`/runs/${run.runId}/events`, { seq, events: batch, version: run.version })
        if (batch.length) { batch = []; seq++ }
        beat = Date.now(); failures = 0
        onAnswer(answer)
      } catch (error) {
        if ((error.status && error.status < 500) || ++failures > 20) { say(`Lost this turn: ${error.message}`); onAnswer({ stop: true }); return }
        await sleep(1000)
      }
      await sleep(FLUSH_MS)
    }
  })()
  return { push: (...events) => { queue.push(...events) }, close: () => { closed = true; return sending } }
}

async function work(run) {
  if (!/^[a-z0-9]+$/.test(run.appId)) throw new Error('Unknown app')
  const started = Date.now(), { root } = placeOf(run.appId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  // Left by a connector that was closed in the middle of a turn.
  for (const name of await readdir(root)) if (name.startsWith('turn-')) await rm(join(root, name), { recursive: true, force: true })
  const dir = await mkdtemp(join(root, 'turn-'))
  let stopped = false, fetching = false, claude, project
  const report = startReport(run, ({ stop, version }) => {
    if (stop && !stopped) { stopped = true; claude?.stop() }
    // Files added from Lovbase's side during the turn: a reference copied into the app.
    if (run.version === undefined || fetching || !(version > project.version)) return
    fetching = true
    void project.pull().then(() => { run.version = project.version }, (error) => say(`Could not fetch the app: ${error.message}`)).finally(() => { fetching = false })
  })
  let last
  try {
    project = await openProject(run)
    await project.pull()
    run.version = project.version
    const content = run.content.map((part) => (part.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } } : part))
    const installed = await project.install(() => report.push({ t: 'call', id: 'install', name: 'run_app_command', input: { command: 'bun install' } }))
    if (installed) report.push({ t: 'result', id: 'install', output: { ok: installed.ok, stdout: installed.output.slice(-2000) } })
    if (installed && !installed.ok) content.push({ type: 'text', text: `(Lovbase: bun install failed before you started:\n${installed.output.slice(-2000)})` })
    if (!stopped) {
      claude = await startClaude(run, project, dir, report.push)
      let answer = await claude.ask(content)
      for (let repairs = 0; ; repairs++) {
        // Also when it failed or was stopped: what was done is kept, as it is in the cloud.
        const trouble = await project.deliver(!stopped && !answer.error)
        run.version = project.version
        if (!trouble || stopped || answer.error) break
        const again = repairs < MAX_REPAIRS
        report.push({ t: 'text', d: '\n\n' }) // What follows is a new answer, not the end of this one.
        answer = await claude.ask([{ type: 'text', text: `${trouble}\n\n${again ? 'Fix this, then finish.' : 'Leave it as it is now, and tell the user briefly what does not work.'}` }])
        if (!again) break
      }
      last = answer.error && !stopped ? { t: 'fail', message: answer.error.slice(0, 4000) } : claude.end()
    }
  } catch (error) { last = { t: 'fail', message: error.message.slice(0, 4000) } } finally {
    report.push(last ?? { t: 'end' })
    claude?.stop()
    await report.close()
    await rm(dir, { recursive: true, force: true })
  }
  if (last?.t === 'fail') say(`Failed: ${last.message.split('\n')[0]}`)
  else say(`${stopped ? 'Stopped' : 'Finished'} after ${Math.round((Date.now() - started) / 1000)}s`)
}

// ── Running ──

const version = await claudeVersion()
if (!version) quit('Claude Code is not installed here. Install it, run `claude` once to sign in, then run this command again:\n\n  curl -fsSL https://claude.ai/install.sh | bash\n')

const file = join(home, 'computers.json')
const saved = await readFile(file, 'utf8').then(JSON.parse, () => ({}))
const save = async () => {
  await writeFile(file, JSON.stringify(saved, null, 2), { mode: 0o600 })
  await chmod(file, 0o600)
}
token = saved[origin]?.token
// Before the code is used, so that a computer that cannot do the work is not listed as one that can.
await mkdir(home, { recursive: true, mode: 0o700 })
await prepareSandbox()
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
    if (!greeted) { await post('/hello', { protocol: PROTOCOL }); greet() }
    const run = await post('/next', { protocol: PROTOCOL }, 60_000)
    wait = 1000
    if (!run) continue
    say(`Working on a message in ${placeOf(run.appId).app}`)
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
