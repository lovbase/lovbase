import { Hono } from 'hono'
import { UI_MESSAGE_STREAM_HEADERS, type UIMessage } from 'ai'
import type { Container } from '../../di'
import { readJson, type HttpEnv } from '../../http/kit'
import { Logger } from '../../common/logger'
import { withHeartbeat } from '../../common/sse'
import { AccessService, type ProjectCtx } from '../auth/access.service'
import { AppsService } from '../apps/apps.service'
import { ConversationService } from '../projects/conversation.service'
import { RunStreamService } from '../projects/run-stream.service'
import { CreditsService, OutOfCredits } from '../credits/credits.service'
import { LlmService } from '../llm/llm.service'
import { TurnService } from './turn.service'
import { NamingService } from './naming.service'
import { AttachmentsService } from '../storage/attachments.service'
import type { Tier } from '@lovbase/core/billing'
import { JobQueueService } from '../jobs/job-queue.service'
import { ActiveProjectJob, JobRepository } from '../jobs/job.repository'
import { ComputersService } from '../computers/computers.service'

const secondsSince = (t: number) => Math.round((Date.now() - t) / 1000)

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

/**
 * The chat turn. A streaming fetch-style response rather than JSON: the UI consumes the AI SDK's
 * UI message stream, and a turn runs for minutes. The ownership check is `requireProject`, which
 * needs the project id from the path — a plain session check would not be enough.
 */
export function chatRoutes(c: Container) {
  const log = new Logger('chat')
  const access = c.get(AccessService), apps = c.get(AppsService), conversation = c.get(ConversationService),
    runStream = c.get(RunStreamService), credits = c.get(CreditsService), llm = c.get(LlmService),
    turns = c.get(TurnService), naming = c.get(NamingService), attachments = c.get(AttachmentsService),
    jobs = c.get(JobRepository), queue = c.get(JobQueueService), computers = c.get(ComputersService)

  const project = async (req: Request, id: string): Promise<ProjectCtx | null> => {
    try { return await access.requireProject(req.headers, id) } catch { return null }
  }

  return new Hono<HttpEnv>()
    /**
     * The turn already in flight, from its beginning.
     *
     * What the SDK's `resume` asks for on every mount: 204 when nothing is running, and otherwise
     * the whole turn — the part already sent, then the rest as it arrives, indistinguishable to
     * the reader. A reload during a build rejoins the same response instead of a summary of it.
     */
    .get('/:projectId/stream', async (ctx) => {
      const p = await project(ctx.req.raw, ctx.req.param('projectId'))
      if (!p) return ctx.text('unauthorized', 401)

      const job = await jobs.activeForProject(p.project.id)
      const live = job ? { id: job.run_id } : await conversation.liveRun(p.project.id)
      // A run from before runs were named cannot be replayed; there is nothing filed under it.
      if (!live?.id) return ctx.body(null, 204)
      const runId = live.id
      const body = turns.attach(runId) ?? await runStream.replay(
        runId,
        async () => await jobs.runActive(runId) || await conversation.runLive(runId),
        !!job,
        job ? () => jobs.terminalErrorForRun(runId) : undefined,
      )
      // Expired, unavailable, or pre-migration recordings use the client's transcript polling.
      if (!body) return ctx.body(null, 204)
      // The protocol header also applies to resumed UI message streams.
      return withHeartbeat(new Response(body, { headers: { ...SSE_HEADERS, ...UI_MESSAGE_STREAM_HEADERS } }))
    })

    .post('/:projectId', async (ctx) => {
      const req = ctx.req.raw
      const p = await project(req, ctx.req.param('projectId'))
      if (!p) return ctx.text('unauthorized', 401)
      const { user, project: proj } = p
      // A process on its way out must not start a turn it cannot finish. The client says so and
      // asks again; the replacement process is seconds away.
      if (turns.draining) return ctx.json({ error: 'restarting' }, 503)

      // Read the body first: the tier the user picked in the composer arrives with it, and it
      // decides which model answers.
      const { messages, appId, tier, computerId, requestId: explicitRequestId, trigger, messageId } = await readJson<{
        messages: UIMessage[]; appId?: string; tier?: Tier; computerId?: string; requestId?: string
        trigger?: string; messageId?: string
      }>(req, 'bad json')

      // The user's own computer brings its own model, so neither a configured one nor credits are
      // asked of it. It is never swapped for the cloud: that would spend what they chose not to.
      if (computerId) {
        if (typeof computerId !== 'string' || !await computers.ready(user.id, computerId)) return ctx.json({ error: 'computer_offline' }, 409)
      } else {
        const cfg = await llm.configFor({ userId: user.id, workspaceId: proj.workspace_id }, tier)
        if (!cfg) return ctx.text('No model configured: add your own API key under Settings', 409)

        // The gate is "has any budget left", not "can afford this turn": what a turn costs is only
        // knowable once it has run. 402 is the paywall signal the chat UI renders.
        try {
          await credits.assert(proj.workspace_id, 'message')
        } catch (err) {
          if (err instanceof OutOfCredits) return ctx.json({ error: 'out_of_credits', reason: err.reason, balance: err.balance }, 402)
          throw err
        }
      }
      const app = (appId && (await apps.find(proj.id, appId))) || (await apps.list(proj.id))[0]
      if (!app) return ctx.text('no app', 400)

      // Bytes go to object storage, so every downstream step — persistence, the model call, the
      // resumed transcript — sees the same URL-shaped message. After the gates above, not before:
      // a turn rejected for no model or no credits would otherwise pay for an orphaned upload.
      const stored = await attachments.offload(proj.id, messages)

      const lastMessage = stored[stored.length - 1]
      const requestId = ctx.req.header('idempotency-key') || explicitRequestId ||
        `${proj.id}:${trigger ?? 'submit-message'}:${messageId ?? lastMessage?.id ?? crypto.randomUUID()}`
      // Chat, run marker and immutable execution input commit together. Queue delivery happens only
      // after commit, and the job reconciler re-sends it if that nudge is lost.
      let submitted
      try {
        submitted = await jobs.createTurn({
          requestId, projectId: proj.id, appId: app.id, userId: user.id,
          turn: { appId: app.id, messages: stored, ...(computerId ? { computerId } : { tier }) },
        })
      } catch (error) {
        if (error instanceof ActiveProjectJob)
          return ctx.json({ error: 'active_project_job', job: await jobs.stateForProject(proj.id) }, 409)
        throw error
      }
      const { job, created } = submitted
      const runId = job.run_id

      // A project is named from the message that started it, alongside the turn rather than in
      // front of it: the answer is what the user is waiting for, and a title is worth none of it.
      if (created) {
        // A computer's agent names the project itself, so that no cloud model is paid for it.
        if (!computerId) void naming.nameFromFirstMessage(proj, app.id, user.id, stored)
        await queue.enqueue(job.id)
      }

      const body = await runStream.replay(runId, () => jobs.runActive(runId), true, () => jobs.terminalErrorForRun(runId))
      if (!body) return ctx.body(null, 204)

      // When the reader goes away mid-turn, say so, with the two numbers that tell a proxy timeout
      // apart from a browser that left: how far in, and how long the line had been quiet.
      const startedAt = Date.now()
      const stats = { lastByteAt: Date.now() }
      req.signal.addEventListener('abort', async () => {
        if (!await jobs.runActive(runId).catch(() => false)) return
        log.warn(`reader left run ${runId} of ${proj.id} ${secondsSince(startedAt)}s in, ${secondsSince(stats.lastByteAt)}s after the last byte; the turn carries on`)
      }, { once: true })
      return withHeartbeat(new Response(body, { headers: {
        ...UI_MESSAGE_STREAM_HEADERS, 'X-Lovbase-Job-Id': job.id, 'X-Lovbase-Run-Id': runId,
      } }), stats)
    })
}
