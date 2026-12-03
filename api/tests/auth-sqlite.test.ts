import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import type { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { createAuth } from '../src/modules/auth/auth.provider'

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
