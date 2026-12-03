import { Hono } from 'hono'
import type { Container } from '../di'
import type { HttpEnv } from '../http/kit'
import { AccessService } from '../modules/auth/access.service'
import { ConversationService } from '../modules/projects/conversation.service'
import { JobRepository } from '../modules/jobs/job.repository'
import { SandboxService } from '../modules/sandbox/sandbox.service'
import { parseActivity } from '../modules/agent/boris'
import { EventsService, type LovbaseEvent } from './events.service'
import { publishState, type PublishSnapshot } from '../modules/jobs/publish-state'

type Scope = 'project' | 'build' | 'notifications' | 'publish'
const SCOPES = new Set<string>(['project', 'build', 'notifications', 'publish'])
const RUNNING = new Set(['queued', 'waiting_capacity', 'starting', 'running', 'finalizing', 'cancelling'])

/** Authenticated, resumable browser state streams. Every reconnect receives a fresh snapshot. */
export function eventsRoutes(c: Container) {
  const access = c.get(AccessService), events = c.get(EventsService), jobs = c.get(JobRepository),
    conversation = c.get(ConversationService), sandbox = c.get(SandboxService)

  async function projectSnapshot(projectId: string) {
    const [job, chat, live] = await Promise.all([
      jobs.stateForProject(projectId), conversation.getChat(projectId), conversation.liveRun(projectId),
    ])
    const running = !!job && RUNNING.has(job.status)
    return { chat, job, progress: live?.progress ?? null, running: running || !!live, startedAt: job?.startedAt ?? live?.startedAt ?? null }
  }

  async function publishSnapshot(appId: string): Promise<PublishSnapshot> {
    const job = await jobs.latestPublish(appId)
    return { task: job ? publishState(job) : null }
  }

  return new Hono<HttpEnv>().get('/', async (ctx) => {
    const req = ctx.req.raw
    let user
    try { user = await access.requireUser(req.headers) }
    catch { return ctx.text('unauthorized', 401) }

    const projectId = ctx.req.query('projectId'), appId = ctx.req.query('appId')
    const scope = (ctx.req.query('scope') || (projectId ? 'project' : 'notifications')) as Scope
    if (!SCOPES.has(scope)) return ctx.text('invalid scope', 400)
    let project: Awaited<ReturnType<AccessService['requireProject']>> | undefined
    let app: Awaited<ReturnType<AccessService['requireApp']>> | undefined
    try {
      if (scope === 'build' || scope === 'publish') {
        if (!projectId || !appId) return ctx.text('projectId and appId are required', 400)
        app = await access.requireApp(req.headers, projectId, appId)
      } else if (scope === 'project') {
        if (!projectId) return ctx.text('projectId is required', 400)
        project = await access.requireProject(req.headers, projectId)
      }
    } catch { return ctx.text('not found', 404) }

    const topics = scope === 'notifications'
      ? [`user:${user.user.id}`]
      : scope === 'project' ? [`project:${project!.project.id}`] : [`app:${app!.app.id}`]
    const encoder = new TextEncoder()
    let closed = false
    let cleanup = () => {}

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (text: string) => { if (!closed) controller.enqueue(encoder.encode(text)) }
        const send = (type: string, payload: unknown) => write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`)
        const end = () => { if (closed) return; cleanup(); controller.close() }

        let ready = false
        let pending: LovbaseEvent | null = null
        let sequence = 0
        const deliver = (event: LovbaseEvent) => {
          const current = ++sequence
          if (scope === 'notifications') void jobs.notifications(user.user.id).then((items) => { if (current === sequence) send('notifications', items) }).catch(() => {})
          else if (scope === 'publish') void publishSnapshot(app!.app.id)
            .then((snapshot) => { if (current === sequence) send('snapshot', snapshot) })
            .catch(end)
          else if (scope === 'build' && event.type === 'activity') send('activity', event.payload)
          else void projectSnapshot(project!.project.id).then((snapshot) => { if (current === sequence) send('snapshot', snapshot) }).catch(() => {})
        }
        const unsubscribe = events.subscribe(topics, (event) => {
          if (scope === 'publish') {
            const payload = event.payload as { jobId?: string; operation?: string } | null
            // Older workers omit operation; accept their job hints during a rolling update too.
            if (event.type !== 'snapshot' || !payload?.jobId || (payload.operation && payload.operation !== 'publish')) return
          }
          pending = event
          if (ready) deliver(event)
        })
        const heartbeat = setInterval(() => write(': keep-alive\n\n'), 15_000)
        ;(heartbeat as { unref?: () => void }).unref?.()
        cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
        }
        req.signal.addEventListener('abort', cleanup, { once: true })
        send('ready', { scope })

        // Subscribe before reading the snapshot so a state transition cannot land between the two.
        if (scope === 'notifications') {
          send('notifications', await jobs.notifications(user.user.id))
        } else if (scope === 'project') {
          send('snapshot', await projectSnapshot(project!.project.id))
        } else if (scope === 'publish') {
          try { send('snapshot', await publishSnapshot(app!.app.id)) }
          catch { end(); return }
        } else {
          try {
            const activity = await sandbox.activity(app!.app.id, 0)
            send('activity', parseActivity(activity.jsonl))
          } catch { send('activity', { running: false, steps: [], text: '', code: '' }) }
        }
        ready = true
        if (pending) { const event = pending; pending = null; deliver(event) }
      },
      cancel() { cleanup() },
    })

    return new Response(body, { headers: {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    } })
  })
}
