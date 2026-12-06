import 'reflect-metadata'
import { afterAll, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { localPool } from '@lovbase/core/platformdb/local'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Container } from '../src/di'
import { SchemaService } from '../src/database/schema.service'
import { ConfigService } from '../src/config/config.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { AccessService } from '../src/modules/auth/access.service'
import { AppMembersService } from '../src/modules/members/members.service'
import { hashPassword, verifyPassword } from '../src/modules/members/password'
import { dataRoutes } from '../src/modules/data/data.routes'
import { onError, type HttpEnv } from '../src/http/kit'

describe('members-only apps', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-members-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir, WS_RATE_PER_MIN: '100000' })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const data = new ProjectDataService(pool, schema, new ProjectDbService(cfg), limits, new DataUsageService(pool, cfg, schema))
  const projects = new ProjectsService(pool, schema, data, limits)
  const members = new AppMembersService(pool, schema)
  const c = new Container()
    .provide(ProjectsService, () => projects)
    .provide(ProjectDataService, () => data)
    .provide(LimitsService, () => limits)
    .provide(AppMembersService, () => members)
    // No Lovbase session in these requests: every caller identifies itself with a token.
    .provide(AccessService, () => ({ currentUser: async () => null }) as unknown as AccessService)
  const app = new Hono<HttpEnv>().route('/api/data/:workspaceId', dataRoutes(c))
  app.onError(onError)

  afterAll(() => rm(dir, { recursive: true, force: true }))

  async function project(plan = 'free') {
    await schema.ready()
    const owner = 'owner-' + randomUUID()
    await pool.query('INSERT INTO "user"(id,name,email,plan) VALUES($1,$1,$2,$3)', [owner, owner + '@test.invalid', plan])
    const p = await projects.create(owner)
    // A table to read and write, made the way the agent makes one: the owner's token, /schema.
    const r = await call(p.id, p.api_token!, 'POST', '/schema', { sql: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)' })
    expect(r.status).toBe(200)
    return p
  }

  function call(projectId: string, token: string | null, method: string, path: string, body?: unknown) {
    return app.request(`/api/data/${projectId}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }

  async function signIn(projectId: string, username: string, password: string) {
    const r = await call(projectId, null, 'POST', '/auth/login', { username, password })
    return { status: r.status, body: await r.json() as { token: string; member: { role: string }; error?: string } }
  }

  const insert = { sql: 'INSERT INTO notes (body) VALUES ($1)', params: ['hello'] }
  const select = { sql: 'SELECT count(*) AS n FROM notes' }

  test('passwords are salted, slow hashes that only the right password matches', async () => {
    const a = await hashPassword('correct horse'), b = await hashPassword('correct horse')
    expect(a).not.toBe(b)
    expect(a.startsWith('pbkdf2-sha256$100000$')).toBe(true)
    expect(await verifyPassword('correct horse', a)).toBe(true)
    expect(await verifyPassword('correct hors', a)).toBe(false)
  })

  test('a new project is members-only; one from before sign-in existed stays public', async () => {
    const p = await project()
    expect(await members.access(p.id)).toBe('members')
    await pool.query('DELETE FROM lb_app_access WHERE project_id = $1', [p.id])
    expect(await members.access(p.id)).toBe('public')
  })

  test('each role gets exactly what it should from the data API', async () => {
    const p = await project()
    await members.create(p, { username: 'Boss', password: 'boss-password', role: 'admin' })
    await members.create(p, { username: 'clerk', password: 'clerk-password', role: 'editor' })
    await members.create(p, { username: 'auditor', password: 'auditor-password', role: 'viewer' })
    const admin = (await signIn(p.id, 'boss', 'boss-password')).body.token // usernames ignore case
    const editor = (await signIn(p.id, 'clerk', 'clerk-password')).body.token
    const viewer = (await signIn(p.id, 'auditor', 'auditor-password')).body.token

    expect((await call(p.id, editor, 'POST', '/sql', insert)).status).toBe(200)
    expect((await call(p.id, viewer, 'POST', '/sql', select)).status).toBe(200)
    expect((await call(p.id, viewer, 'POST', '/sql', insert)).status).toBe(403)
    expect((await call(p.id, viewer, 'POST', '/sql', { sql: 'DELETE FROM notes' })).status).toBe(403)
    // Nobody but the owner changes the schema, admins included.
    expect((await call(p.id, admin, 'POST', '/schema', { sql: 'DROP TABLE notes' })).status).toBe(403)
    // Managing members: admins yes, editors no.
    expect((await call(p.id, editor, 'GET', '/members')).status).toBe(403)
    const listed = await call(p.id, admin, 'GET', '/members')
    expect(listed.status).toBe(200)
    expect(((await listed.json()) as { members: unknown[] }).members).toHaveLength(3)
    const me = await (await call(p.id, viewer, 'GET', '/auth/me')).json() as { member: { username: string; role: string } }
    expect(me.member).toMatchObject({ username: 'auditor', role: 'viewer' })
  })

  test('a token from another project, a made-up one, or no token at all signs nobody in', async () => {
    const a = await project(), b = await project()
    await members.create(a, { username: 'ann', password: 'ann-password', role: 'editor' })
    const token = (await signIn(a.id, 'ann', 'ann-password')).body.token
    expect((await call(b.id, token, 'POST', '/sql', select)).status).toBe(401)
    expect((await call(a.id, 'lbm_' + 'x'.repeat(40), 'POST', '/sql', select)).status).toBe(401)
    expect((await call(a.id, null, 'POST', '/sql', select)).status).toBe(401)
    // Wrong username and wrong password read the same.
    const unknown = await signIn(a.id, 'nobody', 'ann-password'), wrong = await signIn(a.id, 'ann', 'not-the-password')
    expect([unknown.status, wrong.status]).toEqual([401, 401])
    expect(unknown.body.error).toBe(wrong.body.error)
  })

  test('ten wrong passwords lock the account for a while, even against the right one', async () => {
    const p = await project()
    await members.create(p, { username: 'target', password: 'right-password', role: 'editor' })
    for (let i = 0; i < 10; i++) expect((await signIn(p.id, 'target', 'wrong-password')).status).toBe(401)
    expect((await signIn(p.id, 'target', 'right-password')).status).toBe(429)
  })

  test('a new password or a lower role signs the member out everywhere', async () => {
    const p = await project()
    const m = await members.create(p, { username: 'pat', password: 'first-password', role: 'editor' })
    let token = (await signIn(p.id, 'pat', 'first-password')).body.token
    await members.update(p.id, m.id, { password: 'second-password' })
    expect((await call(p.id, token, 'POST', '/sql', select)).status).toBe(401)
    token = (await signIn(p.id, 'pat', 'second-password')).body.token
    await members.update(p.id, m.id, { role: 'viewer' })
    expect((await call(p.id, token, 'POST', '/sql', select)).status).toBe(401)
    await members.remove(p.id, m.id)
    expect((await signIn(p.id, 'pat', 'second-password')).status).toBe(401)
  })

  test('an admin cannot lock themselves out by demoting or removing themselves', async () => {
    const p = await project()
    const m = await members.create(p, { username: 'root', password: 'root-password', role: 'admin' })
    const token = (await signIn(p.id, 'root', 'root-password')).body.token
    expect((await call(p.id, token, 'PATCH', `/members/${m.id}`, { role: 'viewer' })).status).toBe(403)
    expect((await call(p.id, token, 'DELETE', `/members/${m.id}`)).status).toBe(403)
  })

  test('Free has room for three members per app; paid plans have no limit', async () => {
    const free = await project('free'), pro = await project('pro')
    for (const u of ['a', 'b', 'c']) await members.create(free, { username: u, password: 'password-' + u, role: 'editor' })
    await expect(members.create(free, { username: 'd', password: 'password-d', role: 'editor' })).rejects.toThrow(/LIMIT:/)
    for (const u of ['a', 'b', 'c', 'd', 'e']) await members.create(pro, { username: u, password: 'password-' + u, role: 'editor' })
    expect(await members.list(pro.id)).toHaveLength(5)
    await expect(members.create(pro, { username: 'A', password: 'password-a', role: 'editor' })).rejects.toThrow(/taken/)
  })

  test('a public build carries a token for rows only, which stops working once members-only', async () => {
    const p = await project()
    await members.setAccess(p.id, 'public')
    const appToken = await members.appToken(p.id)
    expect(appToken.startsWith('lba_')).toBe(true)
    expect((await call(p.id, appToken, 'POST', '/sql', insert)).status).toBe(200)
    expect((await call(p.id, appToken, 'POST', '/schema', { sql: 'DROP TABLE notes' })).status).toBe(403)
    const before = (await projects.get(p.id)).api_token
    const r = await members.setAccess(p.id, 'members')
    expect(r.tokenRotated).toBe(true)
    // The workspace token that older public builds carried is replaced, and the app token refused.
    expect((await projects.get(p.id)).api_token).not.toBe(before)
    expect((await call(p.id, before!, 'POST', '/sql', select)).status).toBe(401)
    expect((await call(p.id, appToken, 'POST', '/sql', select)).status).toBe(401)
  })

  test('apps made from a built-in template stay public: their client has no sign-in', async () => {
    const p = await project()
    await pool.query(
      `INSERT INTO lb_template_instances(project_id,template_id,version,locale,user_id,request_id,demo,seed_revision)
       VALUES($1,'inventory',1,'en',$2,$3,0,1)`, [p.id, p.owner_id, randomUUID()])
    await expect(members.setAccess(p.id, 'members')).rejects.toThrow(/cannot ask people to sign in/)
    expect((await members.setAccess(p.id, 'public')).mode).toBe('public')
  })

  test('a member changing their own password stays signed in on this device only', async () => {
    const p = await project()
    await members.create(p, { username: 'sam', password: 'old-password', role: 'editor' })
    const here = (await signIn(p.id, 'sam', 'old-password')).body.token
    const elsewhere = (await signIn(p.id, 'sam', 'old-password')).body.token
    expect((await call(p.id, here, 'POST', '/auth/password', { current: 'wrong', next: 'new-password' })).status).toBe(403)
    expect((await call(p.id, here, 'POST', '/auth/password', { current: 'old-password', next: 'new-password' })).status).toBe(200)
    expect((await call(p.id, here, 'POST', '/sql', select)).status).toBe(200)
    expect((await call(p.id, elsewhere, 'POST', '/sql', select)).status).toBe(401)
    expect((await signIn(p.id, 'sam', 'new-password')).status).toBe(200)
  })
})
