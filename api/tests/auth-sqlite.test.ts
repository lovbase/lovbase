import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import type { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { createAuth, settledAuth } from '../src/modules/auth/auth.provider'

// Better Auth on the platform's SQLite database, through the Kysely dialect over the pool facade.

const pool = localPool(':memory:')
const cfg = {
  env: { BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret-0123', BETTER_AUTH_URL: 'http://localhost:3000' },
  trustedOrigins: ['http://localhost:3000'],
  authOptions: { github: false, google: false, turnstileSiteKey: null },
} as unknown as ConfigService
const auth = createAuth(cfg, pool)

beforeAll(async () => { await new SchemaService(pool).ready() })
afterAll(async () => { await pool.end() })

describe('Better Auth on SQLite', () => {
  test('signs up with email and password, then signs in', async () => {
    const up = await auth.api.signUpEmail({ body: { email: 'ada@example.com', password: 'correct horse battery', name: 'Ada' } })
    expect(up.user.email).toBe('ada@example.com')
    expect(up.user.emailVerified).toBe(false)
    expect(up.user.createdAt).toBeInstanceOf(Date)

    const row = (await pool.query(`SELECT "emailVerified", "createdAt" FROM "user" WHERE id = $1`, [up.user.id])).rows[0]
    expect(row.emailVerified).toBe(0)
    expect(row.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    const acct = (await pool.query(`SELECT "providerId", password FROM account WHERE "userId" = $1`, [up.user.id])).rows[0]
    expect(acct.providerId).toBe('credential')
    expect(acct.password).toBeTruthy()

    const { headers, response: inn } = await auth.api.signInEmail({
      body: { email: 'ada@example.com', password: 'correct horse battery' },
      returnHeaders: true,
    })
    expect(inn.user.id).toBe(up.user.id)
    const s = (await pool.query(`SELECT "userId", "expiresAt" FROM session WHERE token = $1`, [inn.token])).rows[0]
    expect(s.userId).toBe(up.user.id)
    expect(new Date(s.expiresAt).getTime()).toBeGreaterThan(Date.now())

    // The session cookie reads back through the same tables: dates and booleans come back typed.
    const cookie = (headers.get('set-cookie') ?? '').split(';')[0]
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
    expect(session?.user.id).toBe(up.user.id)
    expect(session?.user.emailVerified).toBe(false)
    expect(session?.session.expiresAt).toBeInstanceOf(Date)
  })

  test('refuses a wrong password and a duplicate sign-up', async () => {
    await expect(auth.api.signInEmail({ body: { email: 'ada@example.com', password: 'wrong password!!' } })).rejects.toThrow()
    await expect(auth.api.signUpEmail({ body: { email: 'ada@example.com', password: 'another password', name: 'Ada 2' } })).rejects.toThrow()
  })
})

describe('an instance whose set-up never finished', () => {
  // In a Worker the set-up belongs to the first visitor's request, and dies with it if they leave.
  test('does not take later requests down with it, and the first that finishes is kept', async () => {
    let made = 0
    const shared = settledAuth(() => {
      const real = createAuth(cfg, pool)
      return ++made === 1 ? { ...real, $context: new Promise<never>(() => {}) } : real
    })
    void shared.api.getSession({ headers: new Headers() })
    expect(await shared.api.getSession({ headers: new Headers() })).toBeNull()
    expect((await shared.handler(new Request('http://localhost:3000/api/auth/get-session'))).status).toBe(200)
    expect(made).toBe(2)
  })

  test('a set-up that failed is tried again by the next request', async () => {
    let made = 0
    const shared = settledAuth(() => {
      const real = createAuth(cfg, pool)
      return ++made === 1 ? { ...real, $context: Promise.reject(new Error('no database yet')) } : real
    })
    await expect(shared.api.getSession({ headers: new Headers() })).rejects.toThrow('no database yet')
    expect(await shared.api.getSession({ headers: new Headers() })).toBeNull()
  })
})

describe('a request that ended in the middle of a query', () => {
  // The Worker drops the request, and with it whatever it was waiting for.
  test('does not keep the database from the ones that come after it', async () => {
    let hang = true
    const leaving = createAuth(cfg, { ...pool, connect: () => pool.connect(), end: () => pool.end(),
      query: (sql: string, params?: unknown[]) => {
        if (!hang) return pool.query(sql, params)
        hang = false
        return new Promise<never>(() => {})
      } } as typeof pool)
    const signIn = () => leaving.handler(new Request('http://localhost:3000/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'whatever-it-is-1' }),
    }))
    void signIn()
    await Bun.sleep(20)
    expect(hang).toBe(false)
    const second = await Promise.race([signIn().then((r) => r.status), Bun.sleep(2000).then(() => 'stuck')])
    expect(second).toBe(401)
  })
})
