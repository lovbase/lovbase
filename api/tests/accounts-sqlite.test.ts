import 'reflect-metadata'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import webpush from 'web-push'
import { localPool } from '@lovbase/core/platformdb/local'
import type { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { WorkspacesService } from '../src/modules/workspaces/workspaces.service'
import { AccountsService } from '../src/modules/accounts/accounts.service'
import { SettingsService } from '../src/modules/accounts/settings.service'
import { UserSettingsService } from '../src/modules/accounts/user-settings.service'
import { TeamProfileService } from '../src/modules/accounts/team-profile.service'
import { InterestService } from '../src/modules/interest/interest.service'
import { AnalyticsService } from '../src/modules/analytics/analytics.service'
import { PushService } from '../src/modules/push/push.service'
import type { UserCtx } from '../src/modules/auth/access.service'

// The small platform services on the SQLite platform database.

const pool = localPool(':memory:')
const schema = new SchemaService(pool)

beforeAll(async () => {
  await schema.ready()
  for (const id of ['u1', 'u2']) await pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$1,$2)', [id, `${id}@test.invalid`])
  await pool.query(`INSERT INTO lb_projects(id,workspace_id,name,ir) VALUES('p1','u1','Demo','{}')`)
})
afterAll(() => pool.end())

test('schema is idempotent', async () => {
  await new SchemaService(pool).ready()
})

test('accounts: admin flag reads back as a boolean, plan and usage in the list', async () => {
  const accounts = new AccountsService(pool, schema, new WorkspacesService(pool, schema))
  expect(await accounts.get('u1')).toEqual({ isAdmin: false })
  await accounts.promoteAdmin('u1')
  expect((await accounts.get('u1'))?.isAdmin).toBe(true)
  expect((await accounts.identity('u1'))?.isAdmin).toBe(true)
  await accounts.setAdmin('u1', false)
  expect((await accounts.identity('u1'))?.isAdmin).toBe(false)
  await pool.query(`INSERT INTO lb_credits(workspace_id,kind,credits) VALUES('u1','turn',7)`)
  const list = await accounts.list()
  const u1 = list.find((a) => a.id === 'u1')!
  expect(u1).toMatchObject({ isAdmin: false, plan: 'free', projects: 1, used: 7, bonus: 0 })
})

test('team profile: empty by default, partial saves keep the rest, bad values are refused', async () => {
  const teams = new TeamProfileService(pool, schema)
  expect(await teams.get('u2')).toEqual({ name: '', kind: null, currency: null, about: '' })
  await teams.save('u2', { name: ' Acme \n Labs ', currency: 'EUR' })
  await teams.save('u2', { kind: 'startups' })
  expect(await teams.get('u2')).toEqual({ name: 'Acme Labs', kind: 'startups', currency: 'EUR', about: '' })
  await expect(teams.save('u2', { about: 'x'.repeat(501) })).rejects.toThrow()
  await expect(teams.save('u2', { kind: 'nope' as any })).rejects.toThrow()
  await pool.query("UPDATE lb_team_profiles SET kind='retired' WHERE workspace_id='u2'")
  expect(await teams.get('u2')).toMatchObject({ name: 'Acme Labs', kind: null })
})

test('settings: JSON values round-trip; user settings upsert', async () => {
  const settings = new SettingsService(pool, schema)
  expect(await settings.get('llm')).toBeNull()
  await settings.set('llm', { model: 'a', n: 1 })
  await settings.set('llm', { model: 'b', n: 2 })
  expect(await settings.get('llm')).toEqual({ model: 'b', n: 2 })
  await settings.delete('llm')
  expect(await settings.get('llm')).toBeNull()

  const user = new UserSettingsService(pool, schema)
  await user.save('u1', { llm_base_url: 'x', llm_api_key_enc: 'k', llm_model: 'm' })
  await user.save('u1', { llm_base_url: 'y', llm_api_key_enc: null, llm_model: 'm' })
  expect(await user.get('u1')).toEqual({ llm_base_url: 'y', llm_api_key_enc: null, llm_model: 'm' })
  await user.clear('u1')
  expect(await user.get('u1')).toBeNull()
})

test('interest: recent and per-target people counts', async () => {
  const interest = new InterestService(pool, schema)
  await interest.record('u1', { kind: 'plan', target: 'pro', source: 'pricing' })
  await interest.record('u1', { kind: 'plan', target: 'pro', source: 'pricing' })
  await interest.record('u2', { kind: 'plan', target: 'pro', source: 'menu' })
  await interest.record(null, { kind: 'pack', source: 'menu' })
  expect((await interest.recent()).length).toBe(4)
  expect((await interest.recent())[0]).toHaveProperty('email')
  expect(await interest.summary()).toEqual([
    { kind: 'plan', target: 'pro', clicks: 3, people: 2 },
    { kind: 'pack', target: '', clicks: 1, people: 0 },
  ])
})

test('analytics: sessions, series and breakdowns', async () => {
  const analytics = new AnalyticsService(pool, schema)
  await analytics.insert('p1', 'v1', 'NZ', 'desktop', [
    { type: 'pageview', path: '/', referrer: 'https://news.invalid', duration_ms: null },
    { type: 'pageview', path: '/about', referrer: null, duration_ms: null },
    { type: 'leave', path: '/about', referrer: null, duration_ms: 4000 },
  ])
  await analytics.insert('p1', 'v2', null, 'mobile', [{ type: 'pageview', path: '/', referrer: null, duration_ms: null }])
  // An old visit, outside the window.
  await pool.query(`INSERT INTO lb_events(project_id,ts,type,visitor) VALUES('p1','2020-01-01T00:00:00.000Z','pageview','v3')`)
  const r = await analytics.report('p1', 7)
  expect(r).toMatchObject({ visitors: 2, pageviews: 3, sessions: 2, bounce: 0.5, live: 2 })
  expect(r.avgDurationMs).toBeGreaterThanOrEqual(2000)
  expect(r.series).toHaveLength(1)
  expect(r.series[0]).toMatchObject({ visitors: 2, pageviews: 3 })
  expect(r.series[0].t).toMatch(/T00:00:00\.000Z$/)
  expect(r.bySource).toEqual(expect.arrayContaining([{ key: 'https://news.invalid', visitors: 1 }, { key: 'Direct', visitors: 1 }]))
  expect(r.byCountry).toEqual(expect.arrayContaining([{ key: 'NZ', visitors: 1 }, { key: 'Unknown', visitors: 1 }]))
  expect(r.byPage[0]).toEqual({ key: '/', visitors: 2 })
  expect((await analytics.report('p1', 1)).series[0].t).toMatch(/T\d\d:00:00\.000Z$/)
})

test('push: subscriptions upsert by endpoint and are removed per user', async () => {
  const keys = webpush.generateVAPIDKeys()
  const cfg = { env: { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:ops@test.invalid' } } as unknown as ConfigService
  const push = new PushService(pool, schema, cfg)
  const sub = { endpoint: 'https://push.invalid/1', keys: { p256dh: 'a', auth: 'b' } }
  expect(await push.save({ user: { id: 'u1' } } as UserCtx, sub)).toEqual({ enabled: true })
  expect(await push.save({ user: { id: 'u2' } } as UserCtx, sub)).toEqual({ enabled: true })
  const rows = (await pool.query('SELECT user_id, enabled FROM lb_push_subscriptions')).rows
  expect(rows).toEqual([{ user_id: 'u2', enabled: 1 }])
  await push.remove({ user: { id: 'u2' } } as UserCtx, sub.endpoint)
  expect((await pool.query('SELECT count(*) AS n FROM lb_push_subscriptions')).rows[0].n).toBe(0)
})
