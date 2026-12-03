import 'reflect-metadata'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { localPool } from '@lovbase/core/platformdb/local'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { SandboxLeaseService } from '../src/modules/sandbox/sandbox-lease.service'

// Sandbox slot leases, on the SQLite platform database.

const pool = localPool(':memory:')
const schema = new SchemaService(pool)
const leases = new SandboxLeaseService(pool, schema, ConfigService.of({
  SANDBOX_SLOT_COUNT: '1', SANDBOX_LEASE_TTL_SECONDS: '15',
  SANDBOX_LEASE_RENEW_SECONDS: '5', CONTAINER_WARM_GRACE_SECONDS: '10',
}))

const count = async (table: string) => Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n)
const row = async (appId: string) => (await pool.query('SELECT * FROM lb_sandbox_leases WHERE app_id = $1', [appId])).rows[0]

beforeEach(async () => {
  await schema.ready()
  for (const t of ['lb_sandbox_leases', 'lb_sandbox_waiting', 'lb_sandbox_counters', 'lb_sandbox_marks']) await pool.query(`DELETE FROM ${t}`)
})
afterAll(() => pool.end())

describe('sandbox slot leases', () => {
  test('is FIFO, but lets the same app take over its warm slot', async () => {
    const first = (await leases.acquire('app-a', 'job-a', 1))!
    expect(first.slotId).toBe(1)
    expect(await leases.acquire('app-b', 'job-b', 2)).toBeNull()

    // A browser preview racing the queued turn must not allocate a second slot for the same app.
    expect(await leases.acquire('app-a', 'web-app-a', 3)).toBeNull()
    expect(await count('lb_sandbox_leases')).toBe(1)
    expect((await row('app-a')).owner_job_id).toBe('job-a')
    expect(await leases.renew(first)).toBe(true)

    expect(await leases.markWarm(first, Date.now() + 10_000)).toBe(true)
    const reused = (await leases.acquire('app-a', 'job-a2', 3))!
    expect(reused.generation).toBe(first.generation)
    expect(await leases.release(first)).toBe(false)

    expect(await leases.beginRelease(reused)).toBe(true)
    expect(await leases.release(reused)).toBe(true)
    const second = await leases.acquire('app-b', 'job-b', 2)
    expect(second?.slotId).toBe(1)
    expect(second?.generation).toBeGreaterThan(first.generation)
  })

  test('expired ownership cannot renew and must be claimed before force release', async () => {
    const lease = (await leases.acquire('app-c', 'job-c', 1))!
    await pool.query('UPDATE lb_sandbox_leases SET lease_until = 0 WHERE app_id = $1', ['app-c'])

    expect(await leases.renew(lease)).toBe(false)
    const [stale] = await leases.stale()
    expect(stale.generation).toBe(lease.generation)
    expect(await leases.claimStale(stale)).toBe(true)
    expect(await leases.forceRelease(stale)).toBe(true)
    expect(await count('lb_sandbox_leases')).toBe(0)
  })

  test('generation stays ahead of the clock even when the counter is behind', async () => {
    await pool.query(`INSERT INTO lb_sandbox_counters (name, value) VALUES ('generation', 1)`)
    const before = Date.now()
    const lease = (await leases.acquire('app-reset', 'job-reset', 1))!
    expect(lease.generation).toBeGreaterThanOrEqual(before)
    const stored = (await pool.query(`SELECT value FROM lb_sandbox_counters WHERE name = 'generation'`)).rows[0].value
    expect(Number(stored)).toBe(lease.generation)
  })

  test('a stale claim for an older generation leaves the newer lease alone', async () => {
    const old = (await leases.acquire('app-orphan', 'job-old', 1))!
    const stale = { ...old, state: 'busy', leaseUntil: 0 }
    await pool.query('UPDATE lb_sandbox_leases SET generation = $2, owner_job_id = $3 WHERE app_id = $1',
      ['app-orphan', old.generation + 1, 'web-app-orphan'])
    expect(await leases.claimStale(stale)).toBe(false)
    expect(await leases.forceRelease(stale)).toBe(false)
    expect(Number((await row('app-orphan')).generation)).toBe(old.generation + 1)
  })

  test('composer activity extends only a warm lease, with one keepalive per window', async () => {
    const lease = (await leases.acquire('app-d', 'job-d', 1))!
    expect(await leases.composerActivity('app-d')).toBeNull()
    await leases.markWarm(lease, Date.now() + 1_000)
    const activity = await leases.composerActivity('app-d')
    expect(activity?.generation).toBe(lease.generation)
    expect(activity!.warmUntil).toBeGreaterThan(Date.now() + 9_000)
    expect(activity!.keepalive).toBe(true)
    expect((await leases.composerActivity('app-d'))!.keepalive).toBe(false)
  })

  test('warm release only after the grace period, and removeApp clears everything', async () => {
    const lease = (await leases.acquire('app-w', 'job-w', 1))!
    await leases.markWarm(lease, Date.now() + 60_000)
    expect(await leases.beginWarmRelease('app-w', lease.generation)).toBeNull()
    await pool.query('UPDATE lb_sandbox_leases SET warm_until = 0 WHERE app_id = $1', ['app-w'])
    expect((await leases.beginWarmRelease('app-w', lease.generation))?.slotId).toBe(1)
    await leases.removeApp('app-w')
    expect(await count('lb_sandbox_leases')).toBe(0)
  })

  test('Pro overtakes queued Free work; aged Free work keeps its FIFO position', async () => {
    const busy = (await leases.acquire('busy', 'busy', 1, 1))!
    expect(await leases.acquire('free', 'free', 2, 2)).toBeNull()
    expect(await leases.acquire('pro', 'pro', 3, 1)).toBeNull()
    await leases.beginRelease(busy); await leases.release(busy)
    expect(await leases.acquire('free', 'free', 2, 2)).toBeNull()
    const pro = (await leases.acquire('pro', 'pro', 3, 1))!
    expect(pro).not.toBeNull()
    await leases.beginRelease(pro); await leases.release(pro)
    // The caller promotes an old Free task to priority 1 once it has waited long enough.
    const aged = (await leases.acquire('free', 'free', 2, 1))!
    expect(aged).not.toBeNull()
    expect(await leases.acquire('new-pro', 'new-pro', 4, 1)).toBeNull()
    await leases.beginRelease(aged); await leases.release(aged)
    expect(await leases.acquire('new-pro', 'new-pro', 4, 1)).not.toBeNull()
  })
})
