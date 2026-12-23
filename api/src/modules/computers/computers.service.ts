import { WorkspacesService } from '../workspaces/workspaces.service'
import type { UIMessage, UIMessageChunk } from 'ai'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Injectable } from '../../di'
import { Logger } from '../../common/logger'
import { DomainError, NotFound, Unauthorized } from '../../common/errors'
import { randomId } from '../../common/ids'
import { EventsService } from '../../common/events.service'
import { ConfigService } from '../../config/config.service'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { isoIn, NOW, nowPlus } from '../../database/sql'
import { SchemaService } from '../../database/schema.service'
import { AgentService, NAME_TOOL, type LocalTools } from '../agent/agent.service'
import { AppsService } from '../apps/apps.service'
import type { UserCtx } from '../auth/access.service'
import { JobRepository } from '../jobs/job.repository'
import type { JobRow } from '../jobs/job.types'
import { ProjectsService } from '../projects/projects.service'
import { RunChunkStore } from '../projects/run-chunk.store'
import { SandboxService } from '../sandbox/sandbox.service'
import { AttachmentsService } from '../storage/attachments.service'
import { TurnTranslator, type TurnEvent } from './turn-events'

// ── Turns answered by an agent on the user's own computer ──
//
// The job is an ordinary one: the worker claims it, holds the app's container, keeps the
// transcript and takes the build snapshot. Only the model loop moves. The worker *offers* the run
// to a computer; its connector claims it, starts the agent installed there, and that agent works
// through the same tools a cloud turn has, served over MCP with a token good for this one run.
// What the agent says comes back as numbered batches in a run recording, which is durable and
// readable from any process, so the worker and the request handlers need not be the same one.
//
// The agent gets no tool that touches the computer itself: a project's contents are not trusted
// to drive someone's shell.

/** A computer polls at least this often, so one quieter than this has gone. */
const ONLINE_MS = 60_000
/** How long one poll for work is held open. */
const POLL_MS = 20_000
/** How long an offered run waits to be claimed. */
const CLAIM_MS = 45_000
/** The connector reports every few seconds; past this its computer slept or lost its network. */
const QUIET_MS = 60_000
/**
 * Inside the 15 minutes a queue consumer may run (app/wrangler.jsonc), with room to start the
 * container and save: a turn that ends itself keeps its work and says why, one that is cut off does not.
 */
const BUDGET_MS = 12 * 60_000
const CHECK_MS = 3_000

const TOKEN_PREFIX = 'lb_computer_'
const RUN_PREFIX = 'lb_local'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const secret = (bytes = 32) => randomBytes(bytes).toString('base64url')
const recordingOf = (runId: string) => `${runId}:computer`

export type Computer = { id: string; name: string; agent: string; online: boolean; lastSeenAt: string | null }
type ComputerRow = { id: string; user_id: string; name: string; agent: string }
type RunRow = {
  run_id: string; computer_id: string; job_id: string; user_id: string; project_id: string; app_id: string
  generation: number; status: 'ready' | 'claimed' | 'done'; created_at: string; last_seen_at: string | null
}
/** What the connector needs to start the agent. */
export type RunBrief = {
  runId: string; mcp: { url: string; token: string }; system: string
  content: ({ type: 'text'; text: string } | { type: 'image'; mediaType: string; data: string })[]
}

@Injectable()
export class ComputersService {
  private readonly log = new Logger('computers')
  /** Runs whose container lease this process already speaks for. */
  private readonly leased = new Set<string>()

  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly schema: SchemaService,
    private readonly cfg: ConfigService,
    private readonly events: EventsService,
    private readonly jobs: JobRepository,
    private readonly chunks: RunChunkStore,
    private readonly agent: AgentService,
    private readonly projects: ProjectsService,
    private readonly apps: AppsService,
    private readonly sandbox: SandboxService,
    private readonly attachments: AttachmentsService,
    private readonly workspaces: WorkspacesService,
  ) {}

  private get origin() { return new URL(this.cfg.env.BETTER_AUTH_URL).origin }

  // ── Connecting ──

  /** The command that connects a computer. Its code works once, for ten minutes. */
  async createCode(ctx: UserCtx) {
    await this.schema.ready()
    await this.pool.query(`DELETE FROM lb_computer_codes WHERE expires_at <= ${NOW}`)
    const code = secret(18)
    await this.pool.query(`INSERT INTO lb_computer_codes(code_hash,user_id,expires_at) VALUES($1,$2,${nowPlus('+10 minutes')})`, [digest(code), ctx.user.id])
    return { command: `curl -fsSL ${this.origin}/connect.mjs | node --input-type=module - ${this.origin} ${code}` }
  }

  /** `previous` is the token this computer already had, so connecting it again does not list it twice. */
  async pair(code: string, name: string, agent: string, previous?: string) {
    await this.schema.ready()
    const used = await this.pool.query(`DELETE FROM lb_computer_codes WHERE code_hash=$1 AND expires_at > ${NOW} RETURNING user_id`, [digest(code)])
    if (!used.rowCount) throw new Unauthorized('This code has expired or was already used. Copy a new command from Lovbase.')
    const userId = used.rows[0].user_id, token = TOKEN_PREFIX + secret()
    const again = previous && await this.pool.query(`UPDATE lb_computers SET token_hash=$1, name=$2, agent=$3, last_seen_at=${NOW}
      WHERE token_hash=$4 AND user_id=$5 AND revoked_at IS NULL RETURNING id`, [digest(token), name, agent, digest(previous), userId])
    if (again && again.rowCount) return { id: String(again.rows[0].id), name, token }
    const id = 'c' + randomId(15)
    await this.pool.query(`INSERT INTO lb_computers(id,user_id,name,agent,token_hash,last_seen_at) VALUES($1,$2,$3,$4,$5,${NOW})`,
      [id, userId, name, agent, digest(token)])
    return { id, name, token }
  }

  async list(ctx: UserCtx): Promise<Computer[]> {
    await this.schema.ready()
    const r = await this.pool.query('SELECT id,name,agent,last_seen_at FROM lb_computers WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at, rowid', [ctx.user.id])
    const since = isoIn(-ONLINE_MS)
    return r.rows.map((c) => ({ id: String(c.id), name: String(c.name), agent: String(c.agent), online: !!c.last_seen_at && c.last_seen_at > since, lastSeenAt: c.last_seen_at }))
  }

  async disconnect(ctx: UserCtx, id: string) {
    await this.pool.query(`UPDATE lb_computers SET revoked_at=${NOW} WHERE id=$1 AND user_id=$2`, [id, ctx.user.id])
    // Its tokens stop here; the worker sees the run closed and ends the turn.
    await this.pool.query(`UPDATE lb_computer_runs SET status='done' WHERE computer_id=$1 AND user_id=$2`, [id, ctx.user.id])
    void this.events.publish(`computer:${id}`, 'revoked')
    return { ok: true }
  }

  /** Whether this user's computer can take a turn now. Someone else's is simply not there. */
  async ready(userId: string, id: string): Promise<boolean> {
    await this.schema.ready()
    return !!(await this.pool.query('SELECT 1 FROM lb_computers WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND last_seen_at > $3', [id, userId, isoIn(-ONLINE_MS)])).rowCount
  }

  async authenticate(token: string | undefined): Promise<ComputerRow> {
    if (!token?.startsWith(TOKEN_PREFIX)) throw new Unauthorized('Connect this computer again from Lovbase')
    await this.schema.ready()
    const r = await this.pool.query(`UPDATE lb_computers SET last_seen_at=${NOW} WHERE token_hash=$1 AND revoked_at IS NULL RETURNING id,user_id,name,agent`, [digest(token)])
    if (!r.rowCount) throw new Unauthorized('Connect this computer again from Lovbase')
    return r.rows[0] as ComputerRow
  }

  // ── The connector's side of a run ──

  /** The next run for this computer, waiting a while for one. Null: ask again. */
  async next(computer: ComputerRow, signal: AbortSignal): Promise<RunBrief | null> {
    let wake = () => {}
    const unsubscribe = this.events.subscribe([`computer:${computer.id}`], () => wake())
    try {
      const deadline = Date.now() + POLL_MS
      while (!signal.aborted) {
        const run = await this.claim(computer)
        if (run) return await this.brief(run)
        const left = deadline - Date.now()
        if (left <= 0) return null
        // Events are best effort, so look again now and then even if none came.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(left, 5_000))
          const done = () => { clearTimeout(timer); resolve() }
          wake = done
          signal.addEventListener('abort', done, { once: true })
        })
      }
      return null
    } finally { unsubscribe() }
  }

  private async claim(computer: ComputerRow): Promise<RunRow | null> {
    const r = await this.pool.query(`UPDATE lb_computer_runs SET status='claimed', last_seen_at=${NOW}
      WHERE status='ready' AND run_id=(SELECT r.run_id FROM lb_computer_runs r JOIN lb_computers c ON c.id=r.computer_id
        WHERE r.computer_id=$1 AND r.status='ready' AND c.revoked_at IS NULL ORDER BY r.created_at, r.rowid LIMIT 1)
      RETURNING *`, [computer.id])
    return (r.rows[0] as RunRow | undefined) ?? null
  }

  private async brief(run: RunRow): Promise<RunBrief> {
    await this.chunks.begin(recordingOf(run.run_id))
    try {
      const [project, job] = await Promise.all([this.projects.get(run.project_id), this.jobs.get(run.job_id)])
      if (!job) throw new NotFound('Task not found')
      const messages = await this.attachments.rehydrate(job.input.messages) as UIMessage[]
      const { system, content } = await this.agent.localBrief(project, run.app_id, run.user_id, messages, () => this.hold(run))
      return { runId: run.run_id, mcp: { url: `${this.origin}/api/computers/mcp`, token: this.runToken(run.run_id) }, system, content }
    } catch (error) {
      await this.record(run, 0, [{ t: 'fail', message: error instanceof Error ? error.message : 'Could not prepare this turn' }])
      throw error
    }
  }

  /** A batch from the connector, or none at all to say it is still working. Answers whether to stop. */
  async report(computer: ComputerRow, runId: string, seq: number, events: TurnEvent[]): Promise<{ stop: boolean }> {
    const r = await this.pool.query(`UPDATE lb_computer_runs SET last_seen_at=${NOW} WHERE run_id=$1 AND computer_id=$2 AND status='claimed' RETURNING *`, [runId, computer.id])
    const run = r.rows[0] as RunRow | undefined
    if (!run) return { stop: true }
    if (events.length) await this.record(run, seq, events)
    return { stop: await this.jobs.cancelRequested(run.job_id) }
  }

  private record(run: RunRow, seq: number, events: TurnEvent[]) {
    return this.chunks.append(recordingOf(run.run_id), seq, JSON.stringify(events))
  }

  // ── The agent's side: tools over MCP ──

  private runToken(runId: string) {
    return `${RUN_PREFIX}.${runId}.${createHmac('sha256', this.cfg.env.BETTER_AUTH_SECRET).update(`computer-run:${runId}`).digest('base64url')}`
  }

  /** The tools of the one run this token was made for, while that run is going. */
  async toolsFor(token: string | undefined): Promise<LocalTools> {
    const [prefix, runId, signature] = token?.split('.') ?? []
    if (prefix !== RUN_PREFIX || !runId || !signature) throw new Unauthorized()
    const expected = Buffer.from(this.runToken(runId)), given = Buffer.from(token!)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new Unauthorized()
    const run = (await this.pool.query(`SELECT * FROM lb_computer_runs WHERE run_id=$1 AND status='claimed'`, [runId])).rows[0] as RunRow | undefined
    if (!run || await this.jobs.cancelRequested(run.job_id)) throw new Unauthorized('This turn is over')
    const project = await this.projects.get(run.project_id)
    if (!await this.workspaces.forMember(run.user_id, project.workspace_id)) throw new Unauthorized()
    return this.agent.localTools(project, run.app_id, run.user_id, () => this.hold(run))
  }

  /** Speak for the job's container lease, and make sure the container holds the app's source. */
  private async hold(run: RunRow): Promise<boolean> {
    if (!this.sandbox.configured) return false
    if (!this.leased.has(run.run_id)) {
      await this.sandbox.claimLease(run.app_id, Number(run.generation))
      this.leased.add(run.run_id)
    }
    return this.sandbox.restoreIfFresh(run.app_id, () => this.apps.loadSnapshot(run.app_id))
  }

  // ── The worker's side ──

  /** Offer the job's turn to its computer and stream back what the agent does with it. */
  open(job: JobRow, generation: number, signal: AbortSignal): ReadableStream<UIMessageChunk> {
    const runId = job.run_id, computerId = job.input.computerId
    return new ReadableStream<UIMessageChunk>({
      start: async (controller) => {
        const turn = new TurnTranslator(new Set([NAME_TOOL]))
        const send = (chunks: UIMessageChunk[]) => { for (const chunk of chunks) controller.enqueue(chunk) }
        try {
          if (!computerId) throw new DomainError('No computer was chosen')
          send(turn.start())
          await this.pool.query(`INSERT INTO lb_computer_runs(run_id,computer_id,job_id,user_id,project_id,app_id,generation,status)
            VALUES($1,$2,$3,$4,$5,$6,$7,'ready')`, [runId, computerId, job.id, job.user_id, job.project_id, job.app_id, generation])
          await this.events.publish(`computer:${computerId}`, 'run')
          await this.follow(runId, turn, send, signal)
        } catch (error) {
          this.log.warn(`run ${runId} on ${computerId}: ${error instanceof Error ? error.message : String(error)}`)
          send(turn.fail(error instanceof Error ? error.message : String(error)))
        } finally {
          this.leased.delete(runId)
          // Closing the run is what tells the connector to stop its agent, and retires the run's token.
          await this.pool.query(`UPDATE lb_computer_runs SET status='done' WHERE run_id=$1`, [runId]).catch(() => {})
          await this.chunks.discard(recordingOf(runId))
          controller.close()
        }
      },
    })
  }

  private async follow(runId: string, turn: TurnTranslator, send: (chunks: UIMessageChunk[]) => void, signal: AbortSignal) {
    const startedAt = Date.now()
    const reader = await this.chunks.reader(recordingOf(runId))
    let cursor = '0-0', checked = Date.now()
    try {
      while (!turn.ended) {
        if (signal.aborted) return send(turn.abort())
        const rows = await reader.read(cursor)
        for (const row of rows) {
          cursor = row.id
          if (row.kind === 'chunk') for (const event of JSON.parse(row.chunk) as TurnEvent[]) send(turn.push(event))
        }
        if (Date.now() - checked < CHECK_MS) continue
        checked = Date.now()
        const run = (await this.pool.query('SELECT * FROM lb_computer_runs WHERE run_id=$1', [runId])).rows[0] as RunRow | undefined
        const quiet = checked - new Date(run?.last_seen_at ?? startedAt).getTime()
        // Codes, not sentences: the chat says these in the reader's language.
        if (!run || run.status === 'done') send(turn.fail('computer_lost'))
        else if (run.status === 'ready' && quiet > CLAIM_MS) send(turn.fail('computer_offline'))
        else if (run.status === 'claimed' && quiet > QUIET_MS) send(turn.fail('computer_lost'))
        else if (checked - startedAt > BUDGET_MS) send(turn.fail('computer_timeout'))
      }
    } finally { reader.close() }
  }
}
