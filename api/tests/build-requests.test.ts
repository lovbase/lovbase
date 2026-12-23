import 'reflect-metadata'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { buildRequestInput } from '@lovbase/core/build-requests'
import { SchemaService } from '../src/database/schema.service'
import { BuildRequestsService } from '../src/modules/build-requests/build-requests.service'
import type { UserCtx } from '../src/modules/auth/access.service'

const pool = localPool(':memory:')
const schema = new SchemaService(pool)
const service = (siteKey: string | null = null) =>
  new BuildRequestsService(pool, schema, { authOptions: { turnstileSiteKey: siteKey }, env: { TURNSTILE_SECRET_KEY: 'secret' } } as any)
const user = (isAdmin: boolean) => ({ user: { id: 'u', isAdmin } }) as UserCtx
const input = (email = 'Founder@Example.com ') => buildRequestInput.parse({ id: crypto.randomUUID(), email, need: 'Four of us track customers in a sheet.' })
const count = async () => Number((await pool.query('SELECT count(*) AS n FROM lb_build_requests')).rows[0].n)
const realFetch = globalThis.fetch

beforeAll(() => schema.ready(), 30000)
afterEach(async () => { globalThis.fetch = realFetch; await pool.query('DELETE FROM lb_build_requests') })
afterAll(() => pool.end())

test('a request is kept once however often it is sent, and only an admin reads or moves it', async () => {
  const request = input()
  await service().submit(request, '')
  await service().submit(request, '')
  const { rows } = await service().list(user(true))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ email: 'founder@example.com', status: 'new' })
  await service().setStatus(user(true), request.id, 'talking')
  expect((await service().list(user(true))).rows[0].status).toBe('talking')
  await expect(service().list(user(false))).rejects.toThrow('Admin access')
  await expect(service().setStatus(user(false), request.id, 'paid')).rejects.toThrow('Admin access')
})

test('one address, and everyone together, can only send so many', async () => {
  for (let i = 0; i < 3; i++) await service().submit(input('a@example.com'), '')
  await expect(service().submit(input('a@example.com'), '')).rejects.toThrow('Too many')
  for (let i = 0; i < 57; i++) await service().submit(input(`p${i}@example.com`), '')
  await expect(service().submit(input('late@example.com'), '')).rejects.toThrow('Too many')
})

test('with a captcha configured, nothing is stored unless Cloudflare says it passed', async () => {
  let answer: () => Response = () => Response.json({ success: false })
  let sent = ''
  globalThis.fetch = (async (_url: string, init: RequestInit) => { sent = String(init.body); return answer() }) as any
  await expect(service('site').submit(input(), 'token')).rejects.toThrow('robot')
  answer = () => { throw new Error('offline') }
  await expect(service('site').submit(input(), 'token')).rejects.toThrow('robot')
  expect(await count()).toBe(0)
  answer = () => Response.json({ success: true })
  await service('site').submit(input(), 'token')
  expect(sent).toContain('response=token')
  expect(await count()).toBe(1)
})

test('an address that is not one, or a request that says nothing, is refused', () => {
  expect(buildRequestInput.safeParse({ ...input(), email: 'nope' }).success).toBe(false)
  expect(buildRequestInput.safeParse({ ...input(), need: 'crm' }).success).toBe(false)
})
