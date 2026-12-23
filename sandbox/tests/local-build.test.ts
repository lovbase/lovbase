import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { sandboxApi } from '../src/app'
import type { SandboxCtx, StaticStore } from '../src/backend'
import type { PageVisit } from '../src/browser-check'

/** Builds made on a user's own computer: stored and opened in a browser, never near a container. */
function fixture(page: PageVisit = { errors: [] }, apiUrl = '') {
  const objects = new Map([['snap/demo/old.js', 'old'], ['snap/demos/index.html', 'another app']])
  const visited: string[] = []
  const store: StaticStore = {
    async list(prefix) { return [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.length })) },
    async get(key) { return objects.has(key) ? { bytes: new TextEncoder().encode(objects.get(key)), contentType: '' } : null },
    async put(key, bytes) { objects.set(key, new TextDecoder().decode(bytes)) },
    async deletePrefix(prefix, keep) {
      let removed = 0
      for (const key of objects.keys()) if (key.startsWith(prefix) && !keep?.has(key)) { objects.delete(key); removed++ }
      return removed
    },
  }
  const ctx: SandboxCtx = {
    token: 'test-token', store, config: { apiUrl, publicApiUrl: apiUrl },
    visit: async (url) => { visited.push(url); return page },
    backend: () => { throw new Error('A container was asked for') },
  }
  const app = new Hono<{ Variables: { sandbox: SandboxCtx } }>()
    .use('*', async (c, next) => { c.set('sandbox', ctx); await next() })
    .route('/', sandboxApi)
  const request = (method: string, path: string, body: unknown, token = 'test-token') => app.request(path, {
    method, body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  return { objects, visited, request }
}
const file = (path: string, content = 'new') => ({ path, content: btoa(content) })

describe('a build from a computer', () => {
  test('replaces the one before it and counts towards the account', async () => {
    const phases: unknown[] = []
    const quota = Bun.serve({ port: 0, fetch: async (req) => { const { phase, appId, bytes } = await req.json() as any; phases.push([phase, appId, bytes]); return Response.json({ reservation: 'r' }) } })
    try {
      const { objects, request } = fixture(undefined, `http://127.0.0.1:${quota.port}`)
      const res = await request('PUT', '/builds/demo', { files: [file('index.html', 'page'), file('assets/a.js', 'code')] })
      expect(await res.json()).toMatchObject({ ok: true, files: 2, removed: 1, bytes: 8 })
      expect(Object.fromEntries(objects)).toEqual({ 'snap/demos/index.html': 'another app', 'snap/demo/index.html': 'page', 'snap/demo/assets/a.js': 'code' })
      expect(phases).toEqual([['reserve', 'demo', 8], ['commit', 'demo', undefined]])
    } finally { await quota.stop(true) }
  })

  test('is refused unless it is a whole build with paths inside it', async () => {
    const { objects, request } = fixture(), before = new Map(objects)
    for (const files of [[], [file('app.js')], [file('index.html'), file('../demos/index.html')], [file('index.html'), file('/x')], [file('index.html'), { path: 'a.js' }]])
      expect((await request('PUT', '/builds/demo', { files })).status).toBe(400)
    expect((await request('PUT', '/builds/de..mo', { files: [file('index.html')] })).status).toBe(400)
    expect((await request('PUT', '/builds/demo', { files: [file('index.html')] }, 'wrong')).status).toBe(401)
    expect(objects).toEqual(before)
  })
})

describe('opening a stored build', () => {
  test('reports what the browser saw', async () => {
    const { visited, request } = fixture({ errors: [{ kind: 'error', message: 'boom' }, { kind: 'error', message: 'boom' }], blank: true })
    expect(await (await request('POST', '/visit', { url: 'https://snap-demo.lovbase.app/api/snap/demo/' })).json())
      .toEqual({ opened: true, errors: [{ kind: 'error', message: 'boom', count: 2 }], earlier: [], blank: true })
    expect(visited).toHaveLength(1)
  })

  test('opens nothing but our own apps', async () => {
    const { visited, request } = fixture()
    for (const url of ['http://snap-demo.lovbase.app/', 'https://evil.test/', 'https://lovbase.app.evil.test/', 'file:///etc/hosts', 'nonsense'])
      expect((await request('POST', '/visit', { url })).status).toBe(400)
    expect(visited).toEqual([])
  })
})
