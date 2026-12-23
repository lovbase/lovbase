import 'reflect-metadata'
import type { Token } from './di'
import { createApi, type Api } from './bootstrap'

// ── What the web app imports ──
// The API and the React app run in one process, so the app's server functions reach services
// directly instead of making an HTTP call to themselves. `useApi` hands over the instance the HTTP
// server already created, so there is exactly one container — one set of pools, one Better Auth.
//
// This is only the in-process door, and it is the single line to delete if the two ever become
// separate services.

let instance: Api | null = null
let booting: Promise<Api> | null = null

/** Register the running application (called by the web server once, at startup). */
export function useApi(app: Api) {
  instance = app
}

/** The application, bootstrapping one on first use if nobody registered one (dev, tests, scripts). */
export function api(): Promise<Api> {
  if (instance) return Promise.resolve(instance)
  booting ??= createApi().then((app) => (instance = app))
  return booting
}

/** Resolve a service. `const projects = await svc(ProjectsService)` */
export async function svc<T>(token: Token<T>): Promise<T> {
  return (await api()).get(token)
}

export { createApi, API_PATHS } from './bootstrap'
// The Worker form (app/src/server.ts): the same bundle, so services are the same classes.
export { workerApi } from './worker-entry'
export type { WorkerApi, WorkerEnv } from './worker-entry'
export type { Api, ApiOptions } from './bootstrap'
export { ConfigService } from './config/config.service'
export { EventsService } from './common/events.service'
export { PushService } from './modules/push/push.service'

// Errors — the web app maps these to its own redirects and UI states.
export { DomainError, Forbidden, NotFound, PlanLimit, QuotaExceeded, SlugTaken, SqlError, TooManyRequests, Unauthorized } from './common/errors'

// Services and their types, grouped the way the modules are.
export { AccessService } from './modules/auth/access.service'
export type { AppCtx, ProjectCtx, SessionUser, UserCtx } from './modules/auth/access.service'
export { assertWorkspaceOwner, WorkspacesService } from './modules/workspaces/workspaces.service'
export type { Invite, WorkspaceMember } from './modules/workspaces/workspaces.service'
export type { Workspace, WorkspaceId, WorkspaceRole } from './modules/workspaces/workspace.types'
export { AccountsService } from './modules/accounts/accounts.service'
export type { Account, AccountRow } from './modules/accounts/accounts.service'
export { SettingsService } from './modules/accounts/settings.service'
export { UserSettingsService } from './modules/accounts/user-settings.service'
export { TeamProfileService } from './modules/accounts/team-profile.service'
export type { UserSettings } from './modules/accounts/user-settings.service'
export { AgentService } from './modules/agent/agent.service'
export { SkillsService } from './modules/agent/skills.service'
export { TurnService } from './modules/agent/turn.service'
export { ComputersService } from './modules/computers/computers.service'
export type { Computer } from './modules/computers/computers.service'
export { JobRepository } from './modules/jobs/job.repository'
export { FeedbackService } from './modules/feedback/feedback.service'
export type { FeedbackRow } from './modules/feedback/feedback.service'
export { JobQueueService } from './modules/jobs/job-queue.service'
export type { JobState, JobStatus, TurnRecovery } from './modules/jobs/job.types'
export type { PublishTaskState, PublishSnapshot } from './modules/jobs/publish-state'
export { parseActivity, summarize } from './modules/agent/boris'
export type { BorisActivity, BorisStep } from './modules/agent/boris'
export { AnalyticsService } from './modules/analytics/analytics.service'
export { AppsService } from './modules/apps/apps.service'
export { InterestService } from './modules/interest/interest.service'
export type { Intent, IntentRow } from './modules/interest/interest.service'
export { CoversService } from './modules/storage/covers.service'
export { EdgeAnalyticsService } from './modules/analytics/edge-analytics.service'
export { AttachmentsService } from './modules/storage/attachments.service'
export { FILES_PREFIX } from './modules/storage/attachments.service'
export type { App, AppFile } from './modules/apps/apps.service'
export { RESERVED_SUBDOMAINS, looksLikePreviewHost } from './modules/apps/reserved'
export { BillingService } from './modules/billing/billing.service'
export { RefundsService } from './modules/billing/refunds.service'
export { OverageService } from './modules/billing/overage.service'
export { CreditsService, OutOfCredits } from './modules/credits/credits.service'
export type { Balance, Grant, PlatformStats, TopUser, UsageRow } from './modules/credits/credits.service'
export { CryptoService } from './modules/crypto/crypto.service'
export { RowsService } from './modules/data/rows.service'
export { LimitsService } from './modules/limits/limits.service'
export { DataUsageService } from './modules/limits/data-usage.service'
export { AppMembersService, type AccessMode, type Member, type Role } from './modules/members/members.service'
export { LlmService } from './modules/llm/llm.service'
export type { LlmConfig, PlatformLlm, TierLlm, TierOption, LlmCatalogEntry, LlmPing } from './modules/llm/llm.service'
export { ConversationService } from './modules/projects/conversation.service'
export type { RunProgress } from './modules/projects/conversation.service'
export { FoldersService } from './modules/projects/folders.service'
export type { Folder } from './modules/projects/folders.service'
export { ProjectsService } from './modules/projects/projects.service'
export type { LogEntry, Project } from './modules/projects/project.types'
export { RatesService } from './modules/billing/rates.service'
export { SandboxService } from './modules/sandbox/sandbox.service'
export { SandboxLeaseService } from './modules/sandbox/sandbox-lease.service'
export type { SandboxLease, StaleSandboxLease } from './modules/sandbox/sandbox-lease.service'
export { ProjectDataService } from './modules/projectdb/project-data.service'
export { ProjectDbService } from './modules/projectdb/project-db.service'
export type { SqlResult, TableInfo } from '@lovbase/core/projectdb'
export { PG_POOL } from './database/pool.provider'

// The Express ⇄ fetch bridge, shared with the web server so both speak the same dialect.
export { requestHeaders, requestUrl, sendFetchResponse, toFetchRequest } from './common/http'

export { ConnectionsService } from './modules/integrations/connections.service'
export { SheetImportsService } from './modules/integrations/sheet-imports.service'
export { McpService } from './modules/integrations/mcp.service'
export type { McpRegistry, McpServer, McpTool } from './modules/integrations/mcp.service'

export { TemplatesService, remixInput } from './modules/templates/templates.service'
export { CommunityTemplatesService, publishTemplateInput, categoryInput } from './modules/templates/community.service'
export type { CommunityTemplate, TemplateCategory, TemplateStatus } from './modules/templates/community.service'
export { InventoryService } from './modules/templates/inventory.service'
export { AppOperationsService } from './modules/development/app-operations.service'
export { McpOAuthService } from './modules/mcp-server/oauth.service'


export { GenerationService } from './modules/agent/generation.service'
export { Product3dService } from './modules/templates/product-3d.service'
export { LedgerService } from './modules/templates/ledger.service'
