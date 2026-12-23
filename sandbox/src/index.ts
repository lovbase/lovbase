// Cloudflare host for the sandbox API: one Sandbox container per app (Durable Object), previews
// proxied straight into the container, published apps served from R2. The API itself is in app.ts.
import { Hono } from 'hono'
import { Sandbox, getSandbox, proxyToSandbox } from '@cloudflare/sandbox'
import { notFound, onError, sandboxApi } from './app'
import { servePublished, snapshotCacheControl } from './published-static'
import { verifySnapshotHost } from './snapshot-auth'
import puppeteer from '@cloudflare/puppeteer'
import { mimeFor, shq, type SandboxBackend, type SandboxCtx, type StaticStore } from './backend'
import { DEV_ENV, type BrowserError, type PageVisit } from './browser-check'
import { ProjectDb } from './project-db'
import { PlatformDb } from './platform-db'
import { EventsHub, RunStream } from './runtime-objects'
import type { DbOp } from '@lovbase/core/projectdb'
export { Sandbox, ProjectDb, PlatformDb, RunStream, EventsHub }

type Env = {
  Sandbox: DurableObjectNamespace<Sandbox>
  ProjectDb: DurableObjectNamespace<ProjectDb>
  PlatformDb: DurableObjectNamespace<PlatformDb>
  LOVBASE_API_URL: string
  LOVBASE_PUBLIC_API_URL: string
  SANDBOX_HTTP_PROXY?: string
  SANDBOX_SLEEP_AFTER?: string
  INTERNAL_TOKEN: string
  /** Static hosting for published apps. Absent in local dev, where publishing is simply unavailable. */
  APPS?: R2Bucket
  /** Browser Rendering, for a published app's cover. Absent locally; covers fall back to the wireframe. */
  BROWSER?: Fetcher
}

const APP = '/workspace/app'

/**
 * Where a new sandbox is placed: next to the app server.
 *
 * A Durable Object is created wherever its first request happens to arrive, and stays there for
 * good. One of ours was found in Mumbai while the app that drives it sits in Oregon — and a build
 * is hundreds of round trips from the app to the container, every one of them crossing that
 * distance. The SDK does not pass a location hint through, so the namespace is wrapped and every
 * lookup asks for western North America. Existing objects are unaffected: the hint only ever
 * applies at creation, which is also why this cannot move the one already in Mumbai.
 *
 * Wrapped once per namespace, and kept: `getSandbox` caches its own configuration keyed on the
 * namespace it is handed, and a fresh proxy per request would miss that cache every time.
 */
const PLACEMENT: DurableObjectLocationHint = 'wnam'
const placed = new WeakMap<object, object>()
function nearTheApp<T extends object>(ns: T): T {
  let p = placed.get(ns) as T | undefined
  if (!p) {
    p = new Proxy(ns, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          const get = (target as unknown as DurableObjectNamespace).get.bind(target)
          return (id: DurableObjectId, opts?: DurableObjectNamespaceGetDurableObjectOptions) =>
            get(id, { ...opts, locationHint: opts?.locationHint ?? PLACEMENT })
        }
        const v = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    placed.set(ns, p)
  }
  return p
}

const app = new Hono<{ Bindings: Env; Variables: { sandbox: SandboxCtx } }>()
  // Preview traffic for exposed ports (e.g. 5173-<id>-<token>.<host>) is routed here first.
  .use('*', async (c, next) => (await proxyToSandbox(c.req.raw, c.env)) ?? next())
  // A published app is served from R2 at <slug>.<zone>. Anything that is not the apex (the
  // token-protected API) and not a live preview is treated as a publish slug.
  .use('*', async (c, next) => {
    const url = new URL(c.req.url)
    const isApex = url.hostname.split('.').length <= 2
    if (isApex || !c.env.APPS) return next()
    const label = url.hostname.split('.')[0]!
    if (label.startsWith('snap-') && label.length > 40) {
      const appId = await verifySnapshotHost(label, c.env.INTERNAL_TOKEN)
      if (!appId || !url.pathname.startsWith(`/api/snap/${appId}/`)) return c.text('not found', 404)
      let path: string
      try { path = decodeURIComponent(url.pathname.slice(`/api/snap/${appId}/`.length)) || 'index.html' }
      catch { return c.text('bad path', 400) }
      if (path.includes('..') || path.includes('\\') || [...path].some(char => char.charCodeAt(0) < 32)) return c.text('bad path', 400)
      const hit = (await c.env.APPS.get(`snap/${appId}/${path}`))
        ?? (!path.split('/').at(-1)!.includes('.') ? await c.env.APPS.get(`snap/${appId}/index.html`) : null)
      if (!hit) return c.text('not found', 404)
      return new Response(hit.body, { headers: {
        'Content-Type': mimeFor(hit.key), 'Cache-Control': snapshotCacheControl(hit.key.slice(`snap/${appId}/`.length)),
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      } })
    }
    return (await servePublished(c.env.APPS, url.hostname.split('.')[0]!, url.pathname)) ?? next()
  })
  // Project databases: one Durable Object each, spoken to with `DbOp` messages. Internal only.
  .post('/db/:projectId', async (c) => {
    if (c.req.header('authorization') !== `Bearer ${c.env.INTERNAL_TOKEN}`) return c.json({ error: 'unauthorized' }, 401)
    const projectId = c.req.param('projectId')
    if (!/^[a-z0-9]{1,40}$/.test(projectId)) return c.json({ error: 'bad project' }, 400)
    const stub = nearTheApp(c.env.ProjectDb).get(c.env.ProjectDb.idFromName(projectId))
    const m = JSON.parse(await c.req.text(), unblobs) as DbOp | { op: 'bookmark' } | { op: 'restore'; bookmark: string } | { op: 'destroy' }
    try {
      if (m.op === 'bookmark') return c.json({ result: await stub.bookmark() })
      if (m.op === 'destroy') { await stub.destroy(); return c.json({ result: null }) }
      if (m.op === 'restore') {
        // The object aborts itself to apply the bookmark; the call reports that as an error.
        await stub.restore(m.bookmark).catch(() => {})
        return c.json({ result: null })
      }
      const reply = await stub.call(m)
      const status = 'error' in reply ? reply.status : 200
      return new Response(JSON.stringify(reply, blobs), { status, headers: { 'content-type': 'application/json' } })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err), status: 500 }, 500)
    }
  })
  // The platform database (one object), for an API running outside Workers. Internal only; an API
  // Worker binds the object directly instead.
  .post('/platform', async (c) => {
    if (c.req.header('authorization') !== `Bearer ${c.env.INTERNAL_TOKEN}`) return c.json({ error: 'unauthorized' }, 401)
    const stub = nearTheApp(c.env.PlatformDb).get(c.env.PlatformDb.idFromName('platform'))
    const m = JSON.parse(await c.req.text(), unblobs) as
      | { op: 'begin' | 'exec' | 'commit' | 'rollback'; session: string | null; sql?: string; params?: unknown[] }
      | { op: 'migrate'; version: string; statements: string[] }
      | { op: 'bookmark'; at?: number } | { op: 'restore'; bookmark: string }
    // Point-in-time recovery (DEPLOY.md, "Backups"). The object aborts itself to apply a restore.
    if (m.op === 'bookmark') return c.json(await stub.bookmark(m.at))
    if (m.op === 'restore') { await stub.restore(m.bookmark).catch(() => {}); return c.json({ result: null }) }
    const reply = m.op === 'migrate' ? await stub.migrate(m.version, m.statements)
      : m.op === 'exec' ? await stub.exec(m.session, m.sql ?? '', m.params ?? [])
      : m.op === 'begin' ? await stub.begin(m.session!)
      : m.op === 'commit' ? await stub.commit(m.session!)
      : await stub.rollback(m.session!)
    const failed = !!reply && typeof reply === 'object' && 'error' in reply
    return new Response(JSON.stringify(reply ?? null, blobs), { status: failed ? 400 : 200, headers: { 'content-type': 'application/json' } })
  })
  .use('*', async (c, next) => {
    const env = c.env
    c.set('sandbox', {
      token: env.INTERNAL_TOKEN,
      config: { apiUrl: env.LOVBASE_API_URL, publicApiUrl: env.LOVBASE_PUBLIC_API_URL, httpProxy: env.SANDBOX_HTTP_PROXY || undefined },
      store: env.APPS && r2Store(env.APPS),
      shoot: env.BROWSER && ((url) => screenshot(env.BROWSER!, url)),
      visit: env.BROWSER && ((url) => visitPage(env.BROWSER!, url)),
      // Idle containers are the one cost that runs away on its own: every build leaves one warm.
      // Anything actually working renews this through its own requests — a build execs into its
      // container every two seconds — so the window only has to outlast the gaps in real work.
      backend: (appId, hostname) => cloudflareBackend(getSandbox(nearTheApp(env.Sandbox), appId, { sleepAfter: env.SANDBOX_SLEEP_AFTER || '5m' }), hostname),
    })
    await next()
  })
  .route('/', sandboxApi)
  .notFound(notFound)
  .onError(onError)

export default app

/** BLOB columns travel as `{ "$base64": "…" }`. */
function blobs(_key: string, value: unknown) {
  if (value instanceof Uint8Array) {
    let s = ''
    for (const b of value) s += String.fromCharCode(b)
    return { $base64: btoa(s) }
  }
  return value
}

/** The other way: `{ "$base64": "…" }` back to bytes. */
function unblobs(_key: string, value: unknown) {
  const v = value as { $base64?: unknown }
  if (v && typeof v === 'object' && typeof v.$base64 === 'string' && Object.keys(v).length === 1) {
    const s = atob(v.$base64)
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
    return out
  }
  return value
}

/**
 * One card-sized PNG of a published app.
 *
 * A wide viewport at deviceScaleFactor 2 and a small clip: the card shows this at about 380px, and
 * a full-page shot of a scrolling app is mostly whitespace once it is that small. `networkidle0`
 * rather than `load`, because these apps fetch their rows before there is anything worth
 * photographing, and the browser is closed in a finally — a leaked one bills until it times out.
 *
 * A flat picture is worse than none: the card falls back to its drawn wireframe, but a stored black
 * rectangle replaces it for good. This browser has no GPU, so a WebGL app fails to create a context
 * and fades to its background; an app still rendering when the network went quiet looks the same.
 * One retry covers the second case, and nothing helps the first — those want an uploaded cover.
 */
async function screenshot(browser: Fetcher, url: string): Promise<ArrayBuffer | null> {
  const b = await puppeteer.launch(browser)
  try {
    const page = await b.newPage()
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 20_000 })
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 3000))
      const shot = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 1280, height: 800 } })
      const bytes = shot instanceof Uint8Array ? shot : new Uint8Array(shot)
      if (!(await isFlat(b, bytes))) return bytes.buffer as ArrayBuffer
    }
    return null
  } finally {
    await b.close().catch(() => {})
  }
}

/**
 * Load a preview and collect what it throws, for the agent that just changed it.
 *
 * `load` and then a quiet network, the second one bounded: an app that polls or holds a stream
 * open never goes quiet, and that is no reason to report nothing. The last pause lets the page's
 * reports reach the dev server's log, which is read as soon as this returns.
 */
async function visitPage(browser: Fetcher, url: string): Promise<PageVisit> {
  const b = await puppeteer.launch(browser)
  try {
    const page = await b.newPage()
    const errors: BrowserError[] = []
    page.on('pageerror', (e) => { errors.push({ kind: 'error', message: e.stack || e.message }) })
    page.on('console', (m) => {
      // A failed request is logged here as well, without its URL; what the app does about it matters.
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push({ kind: 'console', message: m.text() })
    })
    await page.setViewport({ width: 1280, height: 800 })
    const response = await page.goto(url, { waitUntil: 'load', timeout: 20_000 })
    // An error page loads without throwing anything, and would pass for an app with no errors.
    if (!response?.ok()) throw new Error(`the preview answered HTTP ${response?.status() ?? 'nothing'}`)
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 6_000 }).catch(() => { /* never quiet */ })
    await new Promise((r) => setTimeout(r, 500))
    const blank = await page.evaluate(BLANK_SOURCE).catch(() => false) === true
    return { errors, blank }
  } finally {
    await b.close().catch(() => {})
  }
}

/** Source, like `FLAT_SOURCE` below: no text and nothing drawn, a loading skeleton not counted as blank. */
const BLANK_SOURCE = `!document.body.innerText.trim() && !document.querySelector('canvas,img,svg,video,iframe,[data-slot=skeleton]')`

/**
 * Whether a screenshot is one colour, measured as the spread of luminance over a 64×40 thumbnail.
 * Decoded in a blank tab of the same browser, since the Worker has no image decoder of its own.
 * Real pages measured 14 and up (a mostly white form included); a failed WebGL app measured 0.
 */
async function isFlat(b: Awaited<ReturnType<typeof puppeteer.launch>>, png: Uint8Array): Promise<boolean> {
  const tab = await b.newPage()
  try {
    return (await tab.evaluate(`(${FLAT_SOURCE})(${JSON.stringify(Buffer.from(png).toString('base64'))})`)) === true
  } finally {
    await tab.close().catch(() => {})
  }
}

/** Runs in the page, not the Worker — kept as source because the Worker's types have no DOM. */
const FLAT_SOURCE = `async (b64) => {
  const img = new Image()
  img.src = 'data:image/png;base64,' + b64
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 40
  const g = canvas.getContext('2d')
  g.drawImage(img, 0, 0, 64, 40)
  const px = g.getImageData(0, 0, 64, 40).data
  let sum = 0, squares = 0
  for (let i = 0; i < px.length; i += 4) {
    const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]
    sum += l
    squares += l * l
  }
  const n = px.length / 4, mean = sum / n
  return Math.sqrt(squares / n - mean * mean) < 3
}`

function cloudflareBackend(sb: Sandbox, hostname: string): SandboxBackend {
  return {
    async exec(script, o) {
      const r = await sb.exec(`sh -lc ${shq(script)}`, { cwd: o?.cwd, env: o?.env, timeout: o?.timeoutMs })
      return { success: r.success, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    },
    exists: async (p) => (await sb.exists(p)).exists,
    readFile: async (p) => (await sb.readFile(p)).content,
    async writeFile(p, content) {
      const dir = p.slice(0, p.lastIndexOf('/'))
      if (dir) await sb.mkdir(dir, { recursive: true })
      await sb.writeFile(p, content)
    },
    async listFiles(dir) {
      const r = await sb.listFiles(dir, { recursive: true, includeHidden: true })
      return r.files.filter((f) => f.type === 'file').map((f) => ({ path: f.relativePath, size: f.size }))
    },
    /** Make sure `vite dev` is up, then hand back the preview URL. */
    async preview() {
      const procs = await sb.listProcesses()
      let dev = procs.find((p) => p.id === 'vite' && p.status === 'running')
      if (!dev) {
        dev = await sb.startProcess('bun run dev', { cwd: APP, processId: 'vite', env: DEV_ENV })
        await dev.waitForPort(5173, { timeout: 60_000 })
      }
      const { url } = await sb.exposePort(5173, { hostname, name: 'vite' })
      return { previewUrl: url }
    },
    async logs() {
      const p = await sb.getProcess('vite')
      if (!p) return { running: false }
      const l = await sb.getProcessLogs('vite')
      return { running: p.status === 'running', stdout: l.stdout.slice(-4000), stderr: l.stderr.slice(-4000) }
    },
    async devLog() {
      // Vite's logger writes errors to stderr, and that is where forwarded browser errors go too.
      return (await sb.getProcess('vite')) ? (await sb.getProcessLogs('vite')).stderr : ''
    },
    setEnv: (vars) => sb.setEnvVars(vars),
    /** Best effort: a container that is already gone must not turn a stop into an error. */
    async stop() {
      try { await (sb as unknown as { stop(): Promise<void> }).stop() } catch { /* already stopped */ }
    },
    /**
     * Clear the project *and* release the container instance.
     *
     * Dropping the directory and leaving the container to sleep out on its own looks equivalent
     * and is not: `max_instances` counts running instances, so a destroyed project went on
     * occupying a slot for the whole idle window. With the cap at 2, two of those are the entire
     * capacity — and every call that would free them needs a slot of its own to run, so the
     * system cannot recover from the outside. `stop()` is what actually gives the slot back.
     */
    async destroy() {
      // `--por[t]` / `p[i]`: this very script is the command line of the shell running it, so an
      // unbracketed pattern matches that shell — pkill would kill its own parent and the `rm`
      // below would never run, which is how a "destroyed" project kept coming back. The dev server
      // is matched by its flags, not its binary: `vp dev` runs vite.js as a child, and a project
      // restored from an older snapshot still runs plain `vite`.
      await sb.exec(`sh -lc "pkill -f '0.0.0.0 --por[t] 5173' >/dev/null 2>&1; pkill -9 -f 'p[i] --mode json' >/dev/null 2>&1; rm -rf ${APP} /tmp/boris.* /tmp/lovbase.*"`)
      // Best effort: a container that is already gone must not turn a delete into an error.
      try { await (sb as unknown as { stop(): Promise<void> }).stop() } catch { /* already stopped */ }
    },
  }
}

function r2Store(bucket: R2Bucket): StaticStore {
  return {
    async get(key) {const o=await bucket.get(key);return o ? {bytes:new Uint8Array(await o.arrayBuffer()),contentType:o.httpMetadata?.contentType ?? mimeFor(key)}:null},
    async list(prefix) {
      const out:{key:string;size:number}[]=[];let cursor:string|undefined
      do {const page=await bucket.list({prefix,cursor});out.push(...page.objects.map(o=>({key:o.key,size:o.size})));cursor=page.truncated ? page.cursor:undefined} while(cursor)
      return out
    },
    put: async (key, bytes, contentType) => { await bucket.put(key, bytes, { httpMetadata: { contentType } }) },
    async deletePrefix(prefix, keep) {
      let removed = 0
      let cursor: string | undefined
      do {
        const page = await bucket.list({ prefix, cursor })
        const keys = page.objects.map((o) => o.key).filter((k) => !keep?.has(k))
        if (keys.length) {
          await bucket.delete(keys)
          removed += keys.length
        }
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
      return removed
    },
  }
}
