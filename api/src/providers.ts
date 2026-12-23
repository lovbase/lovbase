import type { Token } from './di'
import { ConfigService } from './config/config.service'
import { PoolCloser } from './database/pool.provider'
import { SchemaService } from './database/schema.service'
import { EventsService } from './common/events.service'
import { CryptoService } from './modules/crypto/crypto.service'
import { AccessService } from './modules/auth/access.service'
import { AccountsService } from './modules/accounts/accounts.service'
import { SettingsService } from './modules/accounts/settings.service'
import { TeamProfileService } from './modules/accounts/team-profile.service'
import { UserSettingsService } from './modules/accounts/user-settings.service'
import { WorkspacesService } from './modules/workspaces/workspaces.service'
import { ProjectsService } from './modules/projects/projects.service'
import { FoldersService } from './modules/projects/folders.service'
import { ConversationService } from './modules/projects/conversation.service'
import { RunChunkStore } from './modules/projects/run-chunk.store'
import { RunStreamService } from './modules/projects/run-stream.service'
import { AppsService } from './modules/apps/apps.service'
import { InterestService } from './modules/interest/interest.service'
import { LimitsService } from './modules/limits/limits.service'
import { DataUsageService } from './modules/limits/data-usage.service'
import { AppMembersService } from './modules/members/members.service'
import { ExportsService } from './modules/entitlements/exports.service'
import { LlmService } from './modules/llm/llm.service'
import { RowsService } from './modules/data/rows.service'
import { SandboxService } from './modules/sandbox/sandbox.service'
import { SandboxLeaseService } from './modules/sandbox/sandbox-lease.service'
import { CreditsService } from './modules/credits/credits.service'
import { StorageReconciler } from './modules/storage/storage-reconciler.service'
import { StorageService } from './modules/storage/storage.service'
import { AttachmentsService } from './modules/storage/attachments.service'
import { AvatarsService } from './modules/storage/avatars.service'
import { CoversService } from './modules/storage/covers.service'
import { GenerationService } from './modules/agent/generation.service'
import { AgentService } from './modules/agent/agent.service'
import { NamingService } from './modules/agent/naming.service'
import { SkillsService } from './modules/agent/skills.service'
import { TurnService } from './modules/agent/turn.service'
import { ReferencesService } from './modules/references/references.service'
import { AnalyticsService } from './modules/analytics/analytics.service'
import { EdgeAnalyticsService } from './modules/analytics/edge-analytics.service'
import { BillingService } from './modules/billing/billing.service'
import { RefundsService } from './modules/billing/refunds.service'
import { OverageService } from './modules/billing/overage.service'
import { StorageUsageService } from './modules/limits/storage-usage.service'
import { RatesService } from './modules/billing/rates.service'
import { ModelMeterService } from './modules/billing/model-meter.service'
import { JobRepository } from './modules/jobs/job.repository'
import { JobQueueService } from './modules/jobs/job-queue.service'
import { FeedbackService } from './modules/feedback/feedback.service'
import { PushService } from './modules/push/push.service'
import { ComposioService } from './modules/integrations/composio.service'
import { ConnectionsService } from './modules/integrations/connections.service'
import { SheetImportsService } from './modules/integrations/sheet-imports.service'
import { McpService } from './modules/integrations/mcp.service'
import { AppOperationsService } from './modules/development/app-operations.service'
import { McpOAuthService } from './modules/mcp-server/oauth.service'
import { McpToolsService } from './modules/mcp-server/tools.service'
import { TemplatesService } from './modules/templates/templates.service'
import { InventoryService } from './modules/templates/inventory.service'
import { Product3dService } from './modules/templates/product-3d.service'
import { LedgerService } from './modules/templates/ledger.service'
import { CommunityTemplatesService } from './modules/templates/community.service'
import { ComputersService } from './modules/computers/computers.service'
import { WorkerRuntimeService } from './modules/jobs/worker-runtime.service'
import { ProjectDbService } from './modules/projectdb/project-db.service'
import { ProjectDataService } from './modules/projectdb/project-data.service'

/**
 * Everything the web process builds at boot, in the order it is built. `PoolCloser` comes right
 * after config so that, shutting down in reverse, the pools close after every service using them.
 */
export const WEB_PROVIDERS: Token[] = [
  ConfigService, PoolCloser, SchemaService, EventsService, CryptoService, ProjectDbService, ProjectDataService,
  WorkspacesService, AccessService, AccountsService, SettingsService, UserSettingsService, TeamProfileService,
  ProjectsService, FoldersService, ConversationService, RunChunkStore, RunStreamService,
  AppsService, InterestService, LimitsService, DataUsageService, StorageUsageService, AppMembersService,
  ExportsService, LlmService,
  RowsService, SandboxService, SandboxLeaseService, CreditsService,
  StorageReconciler, StorageService, AttachmentsService, AvatarsService, CoversService,
  GenerationService, AgentService, NamingService, SkillsService, TurnService, ReferencesService,
  AnalyticsService, EdgeAnalyticsService, BillingService, RefundsService, OverageService, RatesService, ModelMeterService,
  JobRepository, JobQueueService, FeedbackService, PushService,
  ComposioService, ConnectionsService, SheetImportsService, McpService, AppOperationsService,
  McpOAuthService, McpToolsService, TemplatesService, InventoryService, Product3dService, LedgerService, CommunityTemplatesService,
  ComputersService,
  // Runs jobs and maintenance: in this process locally, from Queue messages and Cron Triggers on Cloudflare.
  WorkerRuntimeService,
]

/** @deprecated There is no separate worker process any more; the server runs jobs itself. */
export const WORKER_PROVIDERS: Token[] = WEB_PROVIDERS
