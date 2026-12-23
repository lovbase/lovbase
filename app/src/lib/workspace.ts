import type { Workspace } from '@lovbase/api'

/** What a workspace is called on screen: a personal one goes by its owner until it is given a name. */
export function workspaceName(w: Pick<Workspace, 'name' | 'ownerName'>, t: (key: string, fallback: string) => string) {
  return w.name || t('workspace.ofPerson', "{name}'s workspace").replace('{name}', w.ownerName ?? '')
}

/** Only Free has a plan above it, and only an owner can buy it. */
export const canUpgrade = (w: Pick<Workspace, 'plan' | 'role'>) => w.plan === 'free' && w.role === 'owner'
