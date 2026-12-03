import type { IR } from '@lovbase/core/ir'

/**
 * A workspace. It owns one SQLite database of its own (a Durable Object in production) and any
 * number of apps built on top of it. `ir` and `ddl` describe that database as last read back from
 * it — a cache, refreshed after every schema change, never the source of truth.
 */
export type Project = {
  id: string
  owner_id: string
  name: string
  ir: IR
  ddl: string
  share_token: string | null
  api_token: string
  folder_id: string | null
  starred: boolean
  read_only: boolean
  created_at: string
  updated_at: string
}

export type LogEntry = { id: number; role: string; content: any; created_at: string }
