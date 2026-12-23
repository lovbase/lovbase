import type { Plan } from '@lovbase/core/plans'

/**
 * Whose work it is and who pays for it. A workspace's id and a person's id are both strings, and a
 * personal workspace even shares its owner's, so the type is what keeps one from being passed for
 * the other: only a workspace or a project row hands one out.
 */
export type WorkspaceId = string & { readonly __workspace: true }

/** Owners also manage billing, members and deletion. Members build. */
export type WorkspaceRole = 'owner' | 'member'

/** A workspace as one of its members sees it. */
export type Workspace = {
  id: WorkspaceId
  /** Empty for a personal workspace nobody has named; it goes by its owner's name. */
  name: string
  /** Whose personal workspace it is, or null. */
  ownerName: string | null
  personal: boolean
  role: WorkspaceRole
  plan: Plan
  members: number
}

/** The person doing something and the workspace it is charged to. */
export type Actor = { userId: string; workspaceId: WorkspaceId }

/** Everyone has one personal workspace, made with their account by a trigger, under their own id. */
export const personalWorkspace = (userId: string) => userId as WorkspaceId
