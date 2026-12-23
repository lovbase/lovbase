import { Inject, Injectable } from '../../di'
import { ConfigService } from '../../config/config.service'
import { Forbidden, NotFound, Unauthorized } from '../../common/errors'
import { AccountsService } from '../accounts/accounts.service'
import { AppsService, type App } from '../apps/apps.service'
import { ProjectsService } from '../projects/projects.service'
import type { Project } from '../projects/project.types'
import type { Workspace } from '../workspaces/workspace.types'
import { assertWorkspaceOwner, WorkspacesService } from '../workspaces/workspaces.service'
import { BETTER_AUTH, type BetterAuth } from './auth.provider'

/**
 * Who is asking, and the workspace they are asking in: the one they last chose, or, once a project
 * is part of the context, that project's. What is done is charged to `workspace`, never to the person.
 */
export type SessionUser = { id: string; email: string; name: string; image: string | null; isAdmin: boolean; workspace: Workspace }

/** Everything downstream needs an authenticated caller; these contexts are the only way to get one. */
export type UserCtx = { user: SessionUser }
export type ProjectCtx = UserCtx & { project: Project }
export type AppCtx = ProjectCtx & { app: App }

/**
 * The one place authorization happens.
 *
 * Callers hand in the request headers and get back a context they could not have constructed
 * themselves, so a service that needs a project cannot be reached without an ownership check
 * having run first — forgetting it is a type error rather than a missing line.
 */
@Injectable()
export class AccessService {
  constructor(
    @Inject(BETTER_AUTH) private readonly auth: BetterAuth,
    private readonly accounts: AccountsService,
    private readonly projects: ProjectsService,
    private readonly apps: AppsService,
    private readonly cfg: ConfigService,
    private readonly workspaces: WorkspacesService,
  ) {}

  /** The signed-in user, or null. Never throws. */
  async currentUser(headers: Headers): Promise<SessionUser | null> {
    const s = await this.auth.api.getSession({ headers })
    if (!s) return null
    const [acct, workspace] = await Promise.all([
      this.accounts.get(s.user.id).then((a) => a ?? { isAdmin: false }), this.workspaces.activeFor(s.user.id)])
    // Made together with the account, so a session without one belongs to an account that is gone.
    if (!workspace) return null
    // Bootstrap: emails listed in ADMIN_EMAILS become admins on their next request.
    if (!acct.isAdmin && this.cfg.adminEmails.includes(s.user.email.toLowerCase())) {
      await this.accounts.promoteAdmin(s.user.id)
      acct.isAdmin = true
    }
    return { id: s.user.id, email: s.user.email, name: s.user.name, image: s.user.image ?? null, isAdmin: acct.isAdmin, workspace }
  }

  async requireUser(headers: Headers): Promise<UserCtx> {
    const user = await this.currentUser(headers)
    if (!user) throw new Unauthorized()
    return { user }
  }

  /** The caller in the workspace they name, which another tab may have switched away from. */
  async requireWorkspace(headers: Headers, workspaceId: string): Promise<UserCtx> {
    const { user } = await this.requireUser(headers)
    const workspace = user.workspace.id === workspaceId ? user.workspace : await this.workspaces.forMember(user.id, workspaceId)
    if (!workspace) throw new NotFound('Workspace not found')
    return { user: { ...user, workspace } }
  }

  /** Billing, members and deletion are the owners'. */
  async requireOwner(headers: Headers, workspaceId: string): Promise<UserCtx> {
    const ctx = await this.requireWorkspace(headers, workspaceId)
    assertWorkspaceOwner(ctx.user.workspace)
    return ctx
  }

  async requireAdmin(headers: Headers): Promise<UserCtx> {
    const { user } = await this.requireUser(headers)
    if (!user.isAdmin) throw new Forbidden('Admin access required')
    return { user }
  }

  /** Membership check against the session, never against a client-sent id alone. */
  async requireProject(headers: Headers, projectId: string): Promise<ProjectCtx> {
    return this.projectForUser(await this.requireUser(headers), projectId)
  }

  async projectForUser({ user }: UserCtx, projectId: string): Promise<ProjectCtx> {
    const project = await this.projects.find(projectId)
    const workspace = project && (project.workspace_id === user.workspace.id ? user.workspace : await this.workspaces.forMember(user.id, project.workspace_id))
    if (!workspace) throw new NotFound('Project not found')
    return { user: { ...user, workspace }, project }
  }

  async requireApp(headers: Headers, projectId: string, appId: string): Promise<AppCtx> {
    const ctx = await this.requireProject(headers, projectId)
    const app = await this.apps.find(ctx.project.id, appId)
    if (!app) throw new NotFound('App not found')
    return { ...ctx, app }
  }

  /** A share link is its own capability: read and add rows, never change structure. */
  async requireShared(token: string): Promise<Project> {
    const p = await this.projects.findByShareToken(token)
    if (!p) throw new NotFound('This share link does not exist or has been turned off')
    return p
  }
}
