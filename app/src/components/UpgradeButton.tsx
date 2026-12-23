import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import type { Workspace } from '@lovbase/api'
import { useT } from '../lib/i18n'
import { canUpgrade } from '../lib/workspace'

/** Shown to the people who can act on it: owners of a workspace on Free. */
export function UpgradeButton({
  workspace,
  source,
  className,
  children,
}: {
  workspace: Pick<Workspace, 'plan' | 'role'>
  source: string
  className?: string
  children?: ReactNode
}) {
  const t = useT()
  if (!canUpgrade(workspace)) return null
  return (
    <Link to="/pricing" data-upgrade-source={source} className={className}>
      {children ?? t('nav.upgrade', 'Upgrade')}
    </Link>
  )
}
