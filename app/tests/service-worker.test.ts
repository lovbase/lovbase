import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const origin = 'https://lovbase.test'
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')

function workerHarness(cacheNames: string[] = []) {
  const listeners = new Map<string, (event: any) => void>()
  const stores = new Set(cacheNames)
  let skips = 0, claims = 0
  const opened: string[] = [], focused: string[] = [], shown: unknown[][] = []
  const windows: { url: string; focus: () => Promise<void> }[] = []
  runInNewContext(source, {
    self: {
      location: { origin },
      addEventListener: (name: string, listener: (event: any) => void) => listeners.set(name, listener),
      skipWaiting: async () => { skips++ },
      registration: { showNotification: async (...args: unknown[]) => { shown.push(args) } },
      clients: { claim: async () => { claims++ }, matchAll: async () => windows,
        openWindow: async (url: string) => { opened.push(url) } },
    },
    caches: { keys: async () => [...stores], delete: async (name: string) => stores.delete(name) },
    URL,
  })
  const dispatch = async (name: string, properties = {}) => {
    const pending: Promise<unknown>[] = []
    listeners.get(name)?.({ ...properties, waitUntil: (p: Promise<unknown>) => pending.push(p) })
    await Promise.all(pending)
  }
  return {
    listeners, stores, dispatch, opened, focused, shown,
    skips: () => skips, claims: () => claims,
    addWindow: (url: string) => windows.push({ url, focus: async () => { focused.push(url) } }),
  }
}

test('the worker does not intercept requests, so nothing is served from a cache', () => {
  expect(workerHarness().listeners.has('fetch')).toBe(false)
})

test('a new worker takes over at once and removes the caches the old PWA worker kept', async () => {
  const w = workerHarness(['lovbase-offline-abc', 'lovbase-assets-v1', 'other'])
  await w.dispatch('install')
  expect(w.skips()).toBe(1)
  await w.dispatch('activate')
  expect([...w.stores]).toEqual(['other'])
  expect(w.claims()).toBe(1)
})

test('a push shows a notification that links only to a project on this origin', async () => {
  const w = workerHarness()
  const push = (payload: unknown) => w.dispatch('push', { data: { json: () => payload } })
  await push({ title: 'Done', body: 'Ready', url: '/projects/p1?app=a1', tag: 't' })
  await push({ url: 'https://external.invalid/projects/p1' })
  expect(w.shown).toEqual([
    ['Done', { body: 'Ready', tag: 't', icon: '/icons/icon-192.png', data: { url: `${origin}/projects/p1?app=a1` } }],
    ['Lovbase task completed', { body: 'Your application is ready.', tag: undefined, icon: '/icons/icon-192.png', data: { url: `${origin}/home` } }],
  ])
})

test('notification clicks open the correct app or focus its existing tab, and reject external destinations', async () => {
  const w = workerHarness(), url = `${origin}/projects/p1?app=a1`
  let closed = 0
  const notification = (destination: string) => ({ data: { url: destination }, close: () => { closed++ } })
  await w.dispatch('notificationclick', { notification: notification(url) })
  expect(w.opened).toEqual([url])
  w.addWindow(url)
  await w.dispatch('notificationclick', { notification: notification(url) })
  expect(w.focused).toEqual([url])
  await w.dispatch('notificationclick', { notification: notification('https://external.invalid/projects/p1') })
  expect(w.opened).toHaveLength(1)
  expect(closed).toBe(3)
})
