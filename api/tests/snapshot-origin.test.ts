import 'reflect-metadata'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { verifySnapshotHost } from '@lovbase/sandbox/snapshot-auth'
import { Container } from '../src/di'
import { onError } from '../src/http/kit'
import { ConfigService } from '../src/config/config.service'
import { AccessService } from '../src/modules/auth/access.service'
import { AppsService } from '../src/modules/apps/apps.service'
import { snapshotRoutes } from '../src/modules/storage/snapshot.routes'

test('snapshot entry authorizes ownership and redirects executable content off the authenticated origin', async () => {
  let authorized = false
  let mayRead = true
  const c = new Container()
    .provide(AccessService, () => ({ async requireProject(_headers: Headers, project: string) {
      if (!mayRead) throw new Error('Not found')
      expect(project).toBe('project1')
      authorized = true
    } }) as any)
    .provide(AppsService, () => ({ findById: async () => ({ project_id: 'project1' }) }) as any)
    .provide(ConfigService, () => ({ snapshotsConfigured: true,
      env: { SANDBOX_INTERNAL_TOKEN: 'test-only', BETTER_AUTH_URL: 'https://platform.example' },
      appUrl: (label: string) => `https://${label}.apps.example` }) as any)
  const app = new Hono().route('/api/snap', snapshotRoutes(c)).onError(onError)
  const path = '/api/snap/b123456789ab/game/index.html'

  const r = await app.request(`https://platform.example${path}?mode=public&room=test`)
  expect(authorized).toBe(true)
  expect(r.status).toBe(302)
  const target = new URL(r.headers.get('location')!)
  expect(target.origin).not.toBe('https://platform.example')
  expect(await verifySnapshotHost(target.hostname.split('.')[0]!, 'test-only')).toBe('b123456789ab')
  expect(target.pathname).toBe(path)
  expect(target.searchParams.get('room')).toBe('test')
  expect(r.headers.get('Cache-Control')).toBe('no-store')
  expect(r.headers.get('Referrer-Policy')).toBe('no-referrer')

  mayRead = false
  const denied = await app.request(`https://platform.example${path}`)
  expect(denied.status).toBe(404)
  expect(denied.headers.get('location')).toBeNull()
})
