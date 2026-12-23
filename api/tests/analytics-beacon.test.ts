import 'reflect-metadata'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { Container } from '../src/di'
import { AnalyticsService } from '../src/modules/analytics/analytics.service'
import { analyticsEventsRoutes } from '../src/modules/analytics/events.routes'
import { ProjectsService } from '../src/modules/projects/projects.service'

test('an app on its own origin may send events with credentials, as sendBeacon always does', async () => {
  const stored: unknown[] = []
  const c = new Container()
    .provide(ProjectsService, () => ({ find: async (id: string) => (id === 'p' ? { id } : null) }) as any)
    .provide(AnalyticsService, () => ({ insert: async (...args: unknown[]) => { stored.push(args.at(-1)) } }) as any)
  const app = new Hono().route('/w/:workspaceId/events', analyticsEventsRoutes(c))
  const origin = 'https://shop.lovbase.app', headers = { origin, 'content-type': 'application/json' }
  const requests = [
    app.request('/w/p/events', { method: 'OPTIONS', headers }),
    app.request('/w/p/events', { method: 'POST', headers, body: JSON.stringify({ events: [{ type: 'leave', path: '/', duration_ms: 5 }] }) }),
  ]
  for (const res of await Promise.all(requests)) {
    expect(res.status).toBe(204)
    // Browsers refuse `*` for these.
    expect(res.headers.get('access-control-allow-origin')).toBe(origin)
    expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    expect(res.headers.get('vary')).toBe('Origin')
  }
  expect(stored).toMatchObject([[{ type: 'leave', path: '/', duration_ms: 5 }]])
})
