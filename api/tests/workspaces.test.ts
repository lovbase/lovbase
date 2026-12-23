import 'reflect-metadata'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLANS } from '@lovbase/core/plans'
import { localPool } from '@lovbase/core/platformdb/local'
import { ConfigService } from '../src/config/config.service'
import { SchemaService } from '../src/database/schema.service'
import { AccountsService } from '../src/modules/accounts/accounts.service'
import { AppsService } from '../src/modules/apps/apps.service'
import { AccessService } from '../src/modules/auth/access.service'
import { CreditsService } from '../src/modules/credits/credits.service'
import { DataUsageService } from '../src/modules/limits/data-usage.service'
import { LimitsService } from '../src/modules/limits/limits.service'
import { ProjectDataService } from '../src/modules/projectdb/project-data.service'
import { ProjectDbService } from '../src/modules/projectdb/project-db.service'
import { ProjectsService } from '../src/modules/projects/projects.service'
import { personalWorkspace } from '../src/modules/workspaces/workspace.types'
import { WorkspacesService } from '../src/modules/workspaces/workspaces.service'
import { addPerson } from './fixtures/person'

// A workspace shared by several people. Its id is nobody's user id, so anything that still takes
// one for the other shows up here; most other tests run in a personal workspace, where they match.
describe('workspaces', () => {
  const pool = localPool(':memory:')
  const dir = join(tmpdir(), 'lovbase-workspaces-' + randomUUID())
  const cfg = ConfigService.of({ DATA_DIR: dir })
  const schema = new SchemaService(pool)
  const limits = new LimitsService(pool, cfg, schema)
  const db = new ProjectDbService(cfg)
  const projects = new ProjectsService(pool, schema, new ProjectDataService(pool, schema, db, limits, new DataUsageService(pool, cfg, schema)), limits)
  const credits = new CreditsService(pool, schema)
  const workspaces = new WorkspacesService(pool, schema)
  const session = { api: { getSession: async ({ headers }: { headers: Headers }) => {
    const id = headers.get('x-user')
    return id ? { user: { id, email: `${id}@test.invalid`, name: id } } : null
  } } }
  const access = new AccessService(session as never, new AccountsService(pool, schema), projects, new AppsService(pool, schema, limits), cfg, workspaces)
  const as = (id: string) => new Headers({ 'x-user': id })

  let serial = 0
  async function person(name: string) {
    const id = `${name}-${++serial}`
    await addPerson(pool, id)
    return id
  }
  const subscribe = (id: string) => pool.query(`UPDATE lb_workspaces SET plan = 'pro' WHERE id = $1`, [id])
  /** A paid workspace with an owner and a member who came in by the link. */
  async function team() {
    const owner = await person('owner'), member = await person('member')
    const { id } = await workspaces.create(owner, 'Studio')
    await subscribe(id)
    const { token } = await workspaces.createInvite((await workspaces.forMember(owner, id))!, owner)
    await workspaces.accept(member, token)
    return { id, owner, member, token, asOwner: (await workspaces.forMember(owner, id))!, asMember: (await workspaces.forMember(member, id))! }
  }

  beforeAll(() => schema.ready(), 30_000)
  afterAll(async () => {
    await pool.end()
    db.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })

  test('everyone starts in a workspace of their own', async () => {
    const ana = await person('ana')
    expect(await workspaces.listFor(ana)).toEqual([
      { id: personalWorkspace(ana), name: '', ownerName: ana, personal: true, role: 'owner', plan: 'free', members: 1 },
    ])
    expect((await workspaces.activeFor(ana))!.id).toBe(personalWorkspace(ana))
  })

  test('another workspace is empty-handed until it has a plan', async () => {
    const ana = await person('ana')
    const w = await workspaces.create(ana, '  Studio  ')
    expect(w).toMatchObject({ name: 'Studio', personal: false, role: 'owner', plan: 'free', members: 1, ownerName: null })
    expect((await workspaces.activeFor(ana))!.id).toBe(w.id)
    expect(w.id as string).not.toBe(ana)

    await credits.ensureWelcome(w.id)
    expect((await credits.balanceOf(w.id)).left).toBe(0)
    await expect(credits.assert(w.id, 'message')).rejects.toThrow()
    await expect(projects.create({ userId: ana, workspaceId: w.id })).rejects.toThrow('needs the Pro plan')
    await expect(workspaces.createInvite(w, ana)).rejects.toThrow('needs the Pro plan')

    await subscribe(w.id)
    expect((await credits.balanceOf(w.id)).left).toBe(PLANS.pro.credits)
    expect((await projects.create({ userId: ana, workspaceId: w.id })).workspace_id).toBe(w.id)
    // The personal one is still on its own free plan, with its own welcome credits.
    await credits.ensureWelcome(personalWorkspace(ana))
    expect(await credits.balanceOf(personalWorkspace(ana))).toMatchObject({ plan: 'free' })
    expect((await credits.balanceOf(personalWorkspace(ana))).left).toBeGreaterThan(0)
  })

  test('only so many workspaces may wait for a plan', async () => {
    const ana = await person('ana')
    const made = []
    for (const n of ['One', 'Two', 'Three']) made.push(await workspaces.create(ana, n))
    await expect(workspaces.create(ana, 'Four')).rejects.toThrow('Subscribe one of your other workspaces')
    await subscribe(made[0]!.id)
    expect((await workspaces.create(ana, 'Four')).name).toBe('Four')
  })

  test('a link lets people in as members, and shows what it leads to first', async () => {
    const { id, owner, member, token, asMember } = await team()
    expect(asMember).toMatchObject({ role: 'member', members: 2, plan: 'pro' })
    expect((await workspaces.activeFor(member))!.id).toBe(asMember.id)
    const guest = await person('guest')
    expect(await workspaces.invite(guest, token)).toMatchObject({ name: 'Studio', invitedBy: owner, members: 2, joined: false })
    expect(await workspaces.invite(member, token)).toMatchObject({ joined: true })

    // Opening it again changes nothing: an owner who does so stays an owner.
    await workspaces.accept(owner, token)
    expect((await workspaces.forMember(owner, id))!.role).toBe('owner')
    // The database does not hold the link itself.
    expect(JSON.stringify((await pool.query('SELECT * FROM lb_workspace_invites')).rows)).not.toContain(token)
  })

  test('a link stops working once replaced, revoked, expired or without a plan', async () => {
    const { id, owner, asOwner, token } = await team()
    const guest = await person('guest')
    const dead = (t: string) => expect(workspaces.accept(guest, t)).rejects.toThrow('no longer works')
    const fresh = async () => (await workspaces.createInvite(asOwner, owner)).token

    const second = await fresh()
    await dead(token)
    await workspaces.revokeInvite(asOwner)
    await dead(second)
    expect(await workspaces.inviteOf(asOwner)).toBeNull()

    const third = await fresh()
    expect(await workspaces.inviteOf(asOwner)).not.toBeNull()
    await pool.query(`UPDATE lb_workspace_invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE workspace_id = $1`, [id])
    await dead(third)

    const fourth = await fresh()
    await pool.query(`UPDATE lb_workspaces SET plan = 'free' WHERE id = $1`, [id])
    await dead(fourth)
    await dead('x'.repeat(32))
    expect(await workspaces.forMember(guest, id)).toBeNull()
  })

  test('members build; billing, people and the workspace itself are for owners', async () => {
    const { id, owner, member, asOwner, asMember } = await team()
    const only = 'Only an owner'
    await expect(workspaces.rename(asMember, 'Mine')).rejects.toThrow(only)
    await expect(workspaces.createInvite(asMember, member)).rejects.toThrow(only)
    await expect(workspaces.revokeInvite(asMember)).rejects.toThrow(only)
    await expect(workspaces.setRole(asMember, member, 'owner')).rejects.toThrow(only)
    await expect(workspaces.removeMember(asMember, member, owner)).rejects.toThrow(only)
    await expect(workspaces.remove(asMember)).rejects.toThrow(only)
    await expect(access.requireOwner(as(member), id)).rejects.toThrow(only)
    expect((await access.requireOwner(as(owner), id)).user.workspace.id).toBe(asOwner.id)

    await workspaces.setRole(asOwner, member, 'owner')
    expect((await access.requireOwner(as(member), id)).user.workspace.role).toBe('owner')
  })

  test('there is always an owner', async () => {
    const { owner, member, asOwner } = await team()
    await expect(workspaces.setRole(asOwner, owner, 'member')).rejects.toThrow('someone else an owner')
    await expect(workspaces.removeMember(asOwner, owner, owner)).rejects.toThrow('someone else an owner')
    await workspaces.setRole(asOwner, member, 'owner')
    await workspaces.removeMember(asOwner, owner, owner)
    expect(await workspaces.forMember(owner, asOwner.id)).toBeNull()
    expect((await workspaces.activeFor(owner))!.id).toBe(personalWorkspace(owner))
  })

  test('a personal workspace can be shared, but not taken over or deleted', async () => {
    const ana = await person('ana'), ben = await person('ben')
    await subscribe(ana)
    const own = (await workspaces.activeFor(ana))!
    await workspaces.accept(ben, (await workspaces.createInvite(own, ana)).token)
    await workspaces.setRole(own, ben, 'owner')
    const asBen = (await workspaces.forMember(ben, ana))!
    expect(asBen).toMatchObject({ personal: true, ownerName: ana, role: 'owner' })
    await expect(workspaces.removeMember(asBen, ben, ana)).rejects.toThrow('stays with its owner')
    await expect(workspaces.setRole(asBen, ana, 'member')).rejects.toThrow('stays with its owner')
    await expect(workspaces.remove(own)).rejects.toThrow('cannot be deleted')
  })

  test('its projects open for its members, whichever workspace they have active, and for nobody else', async () => {
    const { id, owner, member, asOwner, asMember } = await team()
    const project = await projects.create({ userId: member, workspaceId: asMember.id })
    expect((await projects.listFor(asOwner.id)).map((p) => [p.id, p.maker?.id])).toEqual([[project.id, member]])

    await workspaces.switchTo(owner, owner)
    const ctx = await access.requireProject(as(owner), project.id)
    // Work in the project is charged to the project's workspace, not to the active one.
    expect(ctx.user.workspace).toMatchObject({ id: asOwner.id, role: 'owner' })

    const stranger = await person('stranger')
    await expect(access.requireProject(as(stranger), project.id)).rejects.toThrow('Project not found')
    await expect(access.requireWorkspace(as(stranger), id)).rejects.toThrow('Workspace not found')
    await expect(workspaces.switchTo(stranger, id)).rejects.toThrow('Workspace not found')

    // Taken out: no projects, no settings, and the old link does not lead back in.
    const { token } = await workspaces.createInvite(asOwner, owner)
    await workspaces.removeMember(asOwner, owner, member)
    await expect(access.requireProject(as(member), project.id)).rejects.toThrow('Project not found')
    await expect(access.requireWorkspace(as(member), id)).rejects.toThrow('Workspace not found')
    expect((await access.requireUser(as(member))).user.workspace.id).toBe(personalWorkspace(member))
    await expect(workspaces.accept(member, token)).rejects.toThrow('no longer works')
    // What they made stays.
    expect((await projects.listFor(asOwner.id))).toHaveLength(1)
  })

  test('one allowance for everyone, and owners see whose work used it', async () => {
    const { owner, member, asOwner, asMember } = await team()
    await credits.charge(asOwner.id, { userId: owner, kind: 'message', credits: 30 })
    await credits.charge(asOwner.id, { userId: member, kind: 'message', credits: 50 })
    await credits.charge(asOwner.id, { kind: 'storage', credits: 5 })
    expect((await credits.balanceOf(asOwner.id)).used).toBe(85)
    expect((await credits.balanceOf(personalWorkspace(member))).used).toBe(0)
    expect((await credits.balanceOf(personalWorkspace(owner))).used).toBe(0)

    const spend = async (w: typeof asOwner) => (await workspaces.members(w)).map((m) => [m.userId, m.role, m.credits30d])
    expect(await spend(asOwner)).toEqual([[owner, 'owner', 30], [member, 'member', 50]])
    expect(await spend(asMember)).toEqual([[owner, 'owner', 0], [member, 'member', 0]])
    expect(await workspaces.owners(asOwner.id)).toEqual([owner])
  })

  test('is only deleted once it is empty and owes nothing', async () => {
    const { id, owner, member, asOwner } = await team()
    const project = await projects.create({ userId: owner, workspaceId: asOwner.id })
    await expect(workspaces.remove(asOwner)).rejects.toThrow('Delete its projects first')
    await projects.remove(project.id)

    await pool.query(`UPDATE lb_workspaces SET stripe_subscription_id = 'sub_x', stripe_status = 'active' WHERE id = $1`, [id])
    await expect(workspaces.remove(asOwner)).rejects.toThrow('Cancel its subscription first')
    await pool.query(`UPDATE lb_workspaces SET stripe_status = 'canceled' WHERE id = $1`, [id])

    await pool.query(`INSERT INTO lb_overage(workspace_id, period_start, period_end, credits) VALUES ($1, '2026-11-01', '2026-12-01', 12)`, [id])
    await expect(workspaces.remove(asOwner)).rejects.toThrow('has not been paid')
    await pool.query(`UPDATE lb_overage SET status = 'paid' WHERE workspace_id = $1`, [id])

    await workspaces.remove(asOwner)
    expect((await workspaces.listFor(member)).map((w) => w.personal)).toEqual([true])
    expect((await workspaces.activeFor(owner))!.personal).toBe(true)
  })
})
