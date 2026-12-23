import type { UIMessage } from 'ai'
import type { Tier } from '@lovbase/core/billing'

export const ACTIVE_JOB_STATUSES = ['queued', 'waiting_capacity', 'starting', 'running', 'finalizing'] as const
export type ActiveJobStatus = typeof ACTIVE_JOB_STATUSES[number]
export type JobStatus = ActiveJobStatus | 'cancelling' | 'cancelled' | 'succeeded' | 'failed' | 'interrupted'

/** Durable recovery information; a preview failure must not imply that source was lost. */
export type TurnRecovery = {
  terminationReason?: 'out_of_credits'
  sourceStatus?: 'saving' | 'saved' | 'failed'
  previewStatus?: 'saving' | 'ready' | 'timed_out' | 'failed' | 'unchanged'
  finalizingStartedAt?: number
  previewStartedAt?: number
  hadPreview?: boolean
  sourceVersion?: number
}

export type TurnJobInput = {
  appId: string
  operation?: 'preview' | 'build' | 'publish'
  messages: UIMessage[]
  tier?: Tier
  /** The user's own computer that answers this turn, in place of a cloud model. */
  computerId?: string
}

export type JobRow = {
  id: string
  request_id: string
  run_id: string
  project_id: string
  app_id: string
  user_id: string
  status: JobStatus
  result?: Record<string, unknown> | null
  input: TurnJobInput
  attempt: number
  worker_id: string | null
  error: string | null
  cancel_requested_at: Date | null
  enqueued_at: Date | null
  started_at: Date | null
  finished_at: Date | null
  created_at: Date
  updated_at: Date
}

/** Why a task failed, as far as the user can act on it. The raw error stays on the server. */
export type NoticeReason = 'credits' | 'computer_offline' | 'computer_lost' | 'computer_timeout' | 'no_model' | 'interrupted'

export type JobNotice = {
  id: string; projectId: string; appId: string; appName: string; projectName: string
  kind: 'completed' | 'failed'
  /** Absent for a chat turn. */
  operation: TurnJobInput['operation'] | null
  reason: NoticeReason | null
  finishedAt: string
}

export type JobState = {
  id: string
  runId: string
  operation?: TurnJobInput['operation']
  status: JobStatus
  createdAt: number
  startedAt: number | null
  cancelRequested: boolean
  queuePosition: number | null
  recovery?: TurnRecovery
}
