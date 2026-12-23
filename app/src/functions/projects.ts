import { createServerFn } from '@tanstack/react-start'
import { planOf } from '@lovbase/core/plans'
import {
  AnalyticsService, AppsService, AttachmentsService, ConversationService, CoversService,
  CreditsService, EdgeAnalyticsService, FILES_PREFIX, FoldersService, JobRepository, LlmService, ProjectsService,
  ProjectDataService, SandboxLeaseService, SandboxService, TeamProfileService, WorkspacesService, assertWorkspaceOwner, svc, type Workspace,
} from '@lovbase/api'
import { ConfigService, type ProjectCtx } from '@lovbase/api'
import { requireProject, requireUser } from './_ctx'
import { randomShareToken } from './_ids'

/** The plan's project cap. A workspace that is not someone's own has none to give until it has a plan. */
const limitFor = (w: Workspace) => (w.plan === 'free' && !w.personal ? 0 : planOf(w.plan).projects)

/** What every signed-in page is drawn around: the workspace, its projects and its balance. A project page is about its own workspace, whichever one was open before. */
export const getProjects = createServerFn()
  .validator((d?: { projectId?: string }) => d ?? {})
  .handler(async ({ data }) => {
  const { user } = data.projectId ? await requireProject(data.projectId) : await requireUser()
  const workspace = user.workspace.id
  const [projects, folders, credits, tiers, team, workspaces] = await Promise.all([
    svc(ProjectsService).then((s) => s.listFor(workspace)),
    svc(FoldersService).then((s) => s.list(workspace)),
    svc(CreditsService).then((s) => s.balanceOf(workspace)),
    svc(LlmService).then((l) => l.tierOptions(planOf(user.workspace.plan).maxTier)),
    svc(TeamProfileService).then((s) => s.get(workspace)),
    svc(WorkspacesService).then((s) => s.listFor(user.id)),
  ])
  return {
    user,
    workspaces,
    credits,
    // The home composer offers the same tiers as the project chat.
    tiers,
    team,
    limit: limitFor(user.workspace),
    folders: folders.map((f) => ({ id: f.id, name: f.name })),
    projects: projects.map((p) => ({
      id: p.id,
      folderId: p.folder_id,
      starred: p.starred,
      mine: p.created_by === user.id,
      maker: p.maker && { name: p.maker.name, email: p.maker.email, image: p.maker.image },
      // The name the first turn or the modeler settled on; the IR's own is the older source
      // and only ever meant anything once it had entities under it.
      name: p.name || (p.ir.appName && p.ir.entities.length ? p.ir.appName : ''),
      entities: p.ir.entities.length,
      tables: p.ir.entities.slice(0, 8).map((e) => e.name),
      shared: !!p.share_token,
      // A real screenshot once one has been taken; until then the card draws a wireframe, which
      // says a project exists but not which one. The key is stable because a cover replaces its
      // predecessor, so the timestamp rides along to keep a stale one out of the cache.
      cover: p.cover_app_id && p.cover_at
        ? `${FILES_PREFIX}public/thumb/${p.id}/${p.cover_app_id}.png?v=${new Date(p.cover_at).getTime()}`
        : null,
      updated_at: new Date(p.updated_at).toISOString(),
    })),
  }
})

export const newProject = createServerFn({ method: 'POST' }).handler(async () => {
  const { user } = await requireUser()
  const projects = await svc(ProjectsService)
  const p = await projects.createFor({ user })
  // Handed over with the id so the page this leads to opens with nothing left to fetch: it used
  // to make this call, then navigate, then load the same state again from a cold cache.
  return { id: p.id, state: await stateOf(user, p, NOTHING_YET) }
})

export const removeProject = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string }) => d)
  .handler(async ({ data }) => {
    const { user, project } = await requireProject(data.projectId)
    assertWorkspaceOwner(user.workspace)
    const [apps, sandbox, projects] = [await svc(AppsService), await svc(SandboxService), await svc(ProjectsService)]
    // Every app of the project holds a container and possibly a published copy; the schema and
    // the workspace role go with the project itself.
    for (const app of await apps.list(project.id)) {
      await sandbox.reclaim(app.id, app.slug)
      await (await svc(SandboxLeaseService)).removeApp(app.id)
    }
    // And what it put in object storage. This was never swept: the rows went and the uploads
    // stayed, unreachable and still billed. Failures here must not block the delete — a stranded
    // object is a cost, a project that will not delete is a bug.
    await Promise.allSettled([
      svc(AttachmentsService).then((s) => s.deleteProject(project.id)),
      svc(CoversService).then((s) => s.deleteProject(project.id)),
    ])
    await projects.remove(project.id)
    return { ok: true }
  })

export const setShare = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; enabled: boolean }) => d)
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    const token = data.enabled ? project.share_token ?? randomShareToken() : null
    await (await svc(ProjectsService)).setShareToken(project.id, token)
    return { token }
  })

/**
 * Put the database back as it was just before a schema change. Every row written since then goes
 * with it; the chat card that offers this says so.
 */
export const undoSchemaChange = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; bookmark: string }) => {
    if (typeof d.bookmark !== 'string' || !d.bookmark || d.bookmark.length > 200) throw new Error('Invalid restore point')
    return { projectId: d.projectId, bookmark: d.bookmark }
  })
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    await (await svc(ProjectDataService)).undo(project, data.bookmark)
    return { ok: true }
  })

export const getProjectState = createServerFn()
  .validator((d: { projectId: string }) => d)
  .handler(async ({ data }) => {
    const { user, project } = await requireProject(data.projectId)
    return stateOf(user, project)
  })

/** What has happened in a project so far. */
async function historyOf(projectId: string) {
  const [projects, conversation, jobs] = await Promise.all([svc(ProjectsService), svc(ConversationService), svc(JobRepository)])
  const [log, chat, job, legacyLive] = await Promise.all([
    projects.history(projectId), conversation.getChat(projectId), jobs.stateForProject(projectId), conversation.liveRun(projectId),
  ])
  return { log, chat, job, legacyLive }
}
type History = Awaited<ReturnType<typeof historyOf>>
/** A project created a moment ago: known without asking. */
const NOTHING_YET: History = { log: [], chat: [], job: null, legacyLive: null }

/**
 * Everything the builder needs to open a project. The person is waiting for this, and every query
 * is a round trip to the database, so all that can be asked at once is.
 */
async function stateOf(user: ProjectCtx['user'], p0: ProjectCtx['project'], known?: History) {
    const projects = await svc(ProjectsService)
    const project = await projects.ensureApiToken(p0)
    const llm = await svc(LlmService)
    const appsSvc = await svc(AppsService)
    const cfgSvc = await svc(ConfigService)
    const [cfg, tiers, { log, chat, job, legacyLive }, apps, team] = await Promise.all([
      llm.configFor({ userId: user.id, workspaceId: user.workspace.id }, undefined, user.workspace.plan),
      llm.tierOptions(planOf(user.workspace.plan).maxTier),
      known ?? historyOf(project.id),
      appsSvc.list(project.id).then((list) => Promise.all(list.map(async (a) => ({
        ...a, built: known ? false : await appsSvc.hasSnapshot(a.id),
      })))),
      svc(TeamProfileService).then((s) => s.get(project.workspace_id)),
    ])
    const jobRunning = !!job && ['queued', 'waiting_capacity', 'starting', 'running', 'finalizing', 'cancelling'].includes(job.status)
    return {
      user: { plan: user.workspace.plan, role: user.workspace.role },
      /** Which starters an empty chat offers. */
      teamKind: team.kind,
      project: { id: project.id, name: project.name, shareToken: project.share_token, apiToken: project.api_token },
      ir: project.ir,
      // Read back from the database after every schema change, never generated from the IR.
      ddl: project.ddl,
      log,
      apps: apps.map((a) => ({
        id: a.id, name: a.name, slug: a.slug, publishedAt: a.published_at,
        url: a.slug ? cfgSvc.appUrl(a.slug) : null,
        // The built copy, when there is one. Versioned by when it was taken so a rebuild is never
        // served from the previous one's cache.
        snapUrl: a.snap_at ? `/api/snap/${a.id}/?v=${Date.parse(a.snap_at)}` : null,
        snapAt: a.snap_at,
        runtimeState: a.runtime_state,
        sourceVersion: Number(a.source_version),
        snapshotVersion: Number(a.snapshot_version),
        // Whether anything has been generated for this app. Not the same as having tables: a
        // calculator or a converter is a perfectly good app with an empty data model, and gating
        // the preview on entities meant Boris could finish and still show "no data model yet".
        built: a.built,
      })),
      chat: chat as any,
      running: jobRunning || !!legacyLive,
      job,
      // The first paint already knows a turn is in flight and when it started, so a page opened
      // mid-build shows the build rather than deciding there is nothing happening.
      progress: legacyLive?.progress ?? null,
      startedAt: job?.startedAt ?? legacyLive?.startedAt ?? null,
      hasKey: !!cfg,
      model: llm.describe(cfg),
      // What the composer offers. Empty when the admin configured nothing, one entry when they
      // configured a single model — the picker hides itself rather than offering a choice of one.
      tiers,
    }
}

// ── Folders & stars ──

export const folderCreate = createServerFn({ method: 'POST' })
  .validator((d: { name: string }) => { if (!d.name?.trim()) throw new Error('The name cannot be empty'); return { name: d.name.trim().slice(0, 40) } })
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    const f = await (await svc(FoldersService)).create(user.workspace.id, data.name)
    return { id: f.id, name: f.name }
  })

export const folderRename = createServerFn({ method: 'POST' })
  .validator((d: { id: string; name: string }) => { if (!d.name?.trim()) throw new Error('The name cannot be empty'); return { id: d.id, name: d.name.trim().slice(0, 40) } })
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    await (await svc(FoldersService)).rename(user.workspace.id, data.id, data.name)
    return { ok: true }
  })

export const folderDelete = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    const { user } = await requireUser()
    await (await svc(FoldersService)).remove(user.workspace.id, data.id)
    return { ok: true }
  })

export const projectMove = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; folderId: string | null }) => d)
  .handler(async ({ data }) => {
    const { user } = await requireProject(data.projectId)
    await (await svc(FoldersService)).moveProject(user.workspace.id, data.projectId, data.folderId)
    return { ok: true }
  })

export const projectStar = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; starred: boolean }) => d)
  .handler(async ({ data }) => {
    const { user } = await requireProject(data.projectId)
    await (await svc(FoldersService)).starProject(user.workspace.id, data.projectId, data.starred)
    return { ok: true }
  })

/**
 * Two sources, each doing only what the other cannot.
 *
 * Cloudflare counts page loads at the edge, per hostname, with the referrer and the geography —
 * unblockable, ninety-three days deep, and with nothing of ours running inside someone's generated
 * app. What it cannot do is stitch page loads into sessions, so time-on-page, bounce and pages per
 * visit come from our own beacon, which is the only thing that sees a session.
 *
 * Neither counts what the other counts. Two answers to the same question would disagree — one
 * blocked by ad blockers, one not — and the pane would be arguing with itself.
 */
export const analytics = createServerFn({ method: 'POST' })
  .validator((d: { projectId: string; days: number }) => ({ projectId: d.projectId, days: [1, 7, 30, 90].includes(d.days) ? d.days : 7 }))
  .handler(async ({ data }) => {
    const { project } = await requireProject(data.projectId)
    const [apps, cfg, edge, ours] = [
      await svc(AppsService), await svc(ConfigService), await svc(EdgeAnalyticsService), await svc(AnalyticsService),
    ]
    // Traffic is measured on the published app; a preview host is our own testing, not an audience.
    const published = (await apps.list(project.id)).find((a) => a.slug && a.published_at)
    const host = published?.slug ? new URL(cfg.appUrl(published.slug)).host : null

    const [traffic, session] = await Promise.all([
      host ? edge.forHost(host, data.days).catch(() => null) : null,
      ours.report(project.id, data.days),
    ])

    return {
      host,
      edgeReady: edge.enabled,
      traffic,
      // Only the three the edge cannot answer. Everything else it answers better.
      engagement: {
        viewsPerVisit: session.viewsPerVisit,
        avgDurationMs: session.avgDurationMs,
        bounce: session.bounce,
      },
    }
  })
