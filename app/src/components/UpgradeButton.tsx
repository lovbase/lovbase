import type { ReactNode } from 'react'
import { Link, useRouter } from '@tanstack/react-router'
import { useT } from '../lib/i18n'

/** Only Free has a plan above it. From Pro on, more use is paid for as it happens. */
export const canUpgradeFrom = (plan?: string | null) => (plan ?? 'free') === 'free'

/** Menu actions share the same destination as visible upgrade links. */
export function useUpgrade(plan: string) {
  const router = useRouter()
  return {
    open: () => {
      if (canUpgradeFrom(plan)) void router.navigate({ to: '/pricing' })
    },
  }
}

export function UpgradeButton({
  plan,
  source,
  className,
  children,
}: {
  plan: string
  source: string
  className?: string
  children?: ReactNode
}) {
  const t = useT()
  if (!canUpgradeFrom(plan)) return null
  return (
    <Link to="/pricing" data-upgrade-source={source} className={className}>
      {children ?? t('nav.upgrade', 'Upgrade')}
    </Link>
  )
}
