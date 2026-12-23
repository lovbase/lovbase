import type { Actor, WorkspaceId } from '../workspaces/workspace.types'
import { ModelMeterService, type ModelContext } from '../billing/model-meter.service'
import type { LlmConfig } from '../llm/llm.service'
import { LimitsService } from '../limits/limits.service'
import { Injectable, Optional } from '../../di'
import { Logger } from '../../common/logger'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { InjectPool, type Pool } from '../../database/pool.provider'
import { bool, isoIn, json, NOW } from '../../database/sql'
import { ConfigService } from '../../config/config.service'
import { CreditsService, isOutOfCredits } from '../credits/credits.service'
import { JobRepository } from '../jobs/job.repository'
import { RatesService } from '../billing/rates.service'
import { measureRequest } from '../billing/run-rounding'
import { LlmService } from '../llm/llm.service'
import { SandboxService } from '../sandbox/sandbox.service'
import type { Tier } from '@lovbase/core/billing'
import type { ObservedUsage } from './model-usage'
import { DomainError } from '../../common/errors'
import { REFERENCE_INSTRUCTIONS } from '../references/reference-tools'

type Run = {
  id: string
  user_id: string
  workspace_id: WorkspaceId
  project_id: string
  app_id: string
  model: string
  tier: Tier
  byok: boolean
  status: string
}
/** How long a generation run's token is honoured, and when an unfinished one is written off. */
const RUN_WINDOW_MS = 31 * 60_000

@Injectable()
export class GenerationService {
  private readonly log = new Logger('generation-meter')
  constructor(
    @InjectPool() private readonly pool: Pool,
    private readonly cfg: ConfigService,
    private readonly credits: CreditsService,
    private readonly rates: RatesService,
    private readonly llm: LlmService,
    private readonly sandbox: SandboxService,
    private readonly limits: LimitsService,
    private readonly models: ModelMeterService,
    @Optional() private readonly jobs?: JobRepository,
  ) {}
  modelFetch(cfg: LlmConfig, ctx: ModelContext) {
    return this.models.fetchFor(cfg, ctx)
  }
  async markCreditExhausted(runId: string) { await this.jobs?.markCreditExhausted(runId) }
  private signature(text: string) {
    return createHmac('sha256', this.cfg.env.BETTER_AUTH_SECRET).update(text).digest('base64url')
  }
  async authorize(token: string): Promise<Run | null> {
    const [prefix, id, signature] = token.split('.')
    if (prefix !== 'lb_run' || !id || !signature) return null
    const expected = this.signature(id)
    if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
      return null
    const r = await this.pool.query(
      `SELECT g.*,p.workspace_id FROM lb_generation_runs g JOIN lb_projects p ON p.id=g.project_id
        WHERE g.id=$1 AND g.status='running' AND g.created_at>$2`,
      [id, isoIn(-RUN_WINDOW_MS)],
    )
    return r.rows[0] ? { ...r.rows[0], byok: bool(r.rows[0].byok) } : null
  }
  async run(
    { userId, workspaceId }: Actor,
    projectId: string,
    appId: string,
    prompt: string,
    tier?: Tier,
    onCharge?: (n: number) => void,
    referenceOptions: { referenceIds?: string[]; fidelity?: boolean; parentRunId?: string } = {},
  ) {
    await this.limits.assertAccount(workspaceId)
    try { await this.credits.assert(workspaceId, 'build_app') }
    catch (error) {
      if (isOutOfCredits(error) && referenceOptions.parentRunId) await this.jobs?.markCreditExhausted(referenceOptions.parentRunId)
      throw error
    }
    const cfg = await this.llm.configFor({ userId, workspaceId }, tier)
    if (!cfg) throw new DomainError('No model configured')
    const id = randomUUID(),
      started = Date.now()
    await this.pool.query(
      'INSERT INTO lb_generation_runs(id,user_id,project_id,app_id,model,tier,byok,parent_run_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, userId, projectId, appId, cfg.model, cfg.tier, cfg.source === 'user', referenceOptions.parentRunId ?? null],
    )
    try {
      const project = await this.pool.query('SELECT api_token FROM lb_projects WHERE id=$1', [projectId])
      return await this.sandbox.run(appId, {
        workspaceId: projectId,
        apiToken: project.rows[0].api_token,
        prompt,
        ...referenceOptions,
        referenceInstructions: REFERENCE_INSTRUCTIONS,
        llm: { baseUrl: '/api/llm/v1', apiKey: `lb_run.${id}.${this.signature(id)}`, model: cfg.model },
      })
    } finally {
      const ms = Date.now() - started,
        container = await this.rates.forContainer(ms)
      await this.pool.query(
        `UPDATE lb_generation_runs SET status='finished',finished_at=${NOW},container_ms=$2,
        container_credits=$3,container_cost=$4 WHERE id=$1`,
        [id, ms, container.credits, container.costUsd],
      )
      await this.settleRun(id)
      const r = await this.pool.query(
        'SELECT coalesce(sum(credits),0) n FROM lb_model_requests WHERE run_id=$1',
        [id],
      )
      onCharge?.(container.credits + Number(r.rows[0].n))
    }
  }
  async beginRequest(run: Run) {
    try {
      if (await this.jobs?.creditExhausted(run.id)) throw new Error('out_of_credits')
      await this.credits.assert(run.workspace_id, 'build_app')
    } catch (error) {
      if (isOutOfCredits(error)) {
        await this.jobs?.markCreditExhausted(run.id)
        // Boris is detached. Returning 402 alone can leave it retrying for minutes.
        await this.sandbox.stopRun(run.app_id, 'out_of_credits')
      }
      throw error
    }
    const id = randomUUID()
    await this.pool.query(
      'INSERT INTO lb_model_requests(id,run_id,user_id,project_id,model,byok) VALUES($1,$2,$3,$4,$5,$6)',
      [id, run.id, run.user_id, run.project_id, run.model, run.byok],
    )
    return id
  }
  async observe(id: string, run: Run, usage: ObservedUsage | null) {
    if (!usage) {
      await this.pool.query(
        "UPDATE lb_model_requests SET status='usage_missing' WHERE id=$1 AND status='pending'",
        [id],
      )
      this.log.warn(`Provider usage missing for request ${id}; no estimated model charge`)
      return
    }
    const pricer = await this.rates.pricerFor(run.model, run.tier)
    const price = pricer.charge(usage, run.byok)
    await measureRequest(this.pool, { id, runId: run.id, usage, charge: price, pricing: pricer.pricing })
    await this.settleRequest(id)
  }
  private async settleRequest(id: string) {
    const r = await this.pool.query(`SELECT m.*,p.workspace_id FROM lb_model_requests m JOIN lb_projects p ON p.id=m.project_id
      WHERE m.id=$1 AND m.status='measured'`, [id]),
      row = r.rows[0]
    if (!row) return
    if (
      await this.credits.charge(row.workspace_id, {
        userId: row.user_id,
        kind: row.kind ?? 'build_app',
        idempotencyKey: 'model:' + id,
        credits: row.credits,
        costUsd: row.cost_usd,
        usage: json(row.usage),
        byok: bool(row.byok),
        projectId: row.project_id,
        model: row.model,
        note: 'Coding model usage',
      })
    )
      await this.pool.query("UPDATE lb_model_requests SET status='charged' WHERE id=$1", [id])
  }
  private async settleRun(id: string) {
    const r = await this.pool.query(
        `SELECT g.*,p.workspace_id FROM lb_generation_runs g JOIN lb_projects p ON p.id=g.project_id
          WHERE g.id=$1 AND g.container_ms IS NOT NULL`,
        [id],
      ),
      row = r.rows[0]
    if (!row) return
    await this.credits.charge(row.workspace_id, {
      userId: row.user_id,
      kind: 'build_app',
      idempotencyKey: 'container:' + id,
      credits: row.container_credits,
      costUsd: row.container_cost,
      containerMs: Number(row.container_ms),
      byok: bool(row.byok),
      projectId: row.project_id,
      model: row.model,
      note: 'Measured container time',
    })
  }
  async reconcile() {
    for (const row of (
      await this.pool.query(
        "SELECT id FROM lb_model_requests WHERE status='measured' ORDER BY created_at, rowid LIMIT 100",
      )
    ).rows)
      await this.settleRequest(row.id)
    for (const row of (
      await this.pool
        .query(`SELECT g.id FROM lb_generation_runs g LEFT JOIN lb_credits c ON c.idempotency_key='container:'||g.id
      WHERE g.container_ms IS NOT NULL AND c.id IS NULL LIMIT 100`)
    ).rows)
      await this.settleRun(row.id)
    await this.pool.query(
      "UPDATE lb_model_requests SET status='usage_missing' WHERE status='pending' AND created_at<$1",
      [isoIn(-RUN_WINDOW_MS)],
    )
    await this.pool.query(
      `UPDATE lb_generation_runs SET status='interrupted',finished_at=${NOW} WHERE status='running' AND created_at<$1`,
      [isoIn(-RUN_WINDOW_MS)],
    )
  }
}
