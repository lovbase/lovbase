import { Link, useRouter } from '@tanstack/react-router'
import { signOut, useSession } from '../lib/auth-client'
import { useT } from '../lib/i18n'
import { resetIdentity } from '../lib/posthog'
import { Button } from './ui/button'
import { LoadFailed } from './ui/loading'

/** What requireAdmin (api/) says to an account that is signed in but is not an admin. */
const REFUSED = 'Admin access required'

/**
 * The admin page when it did not open. Being signed in to the wrong account is the usual reason, and
 * it used to look like a crash; it says which account that is, and offers the way to another one.
 */
export function AdminUnavailable({ error }: { error: unknown }) {
  const t = useT()
  const router = useRouter()
  const { data } = useSession()
  if (!(error instanceof Error && error.message.includes(REFUSED)))
    return <div className="relative min-h-screen bg-ink text-fg"><LoadFailed cover onRetry={() => { void router.invalidate() }} /></div>
  return (
    <main className="min-h-screen bg-ink text-fg flex flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-[15px] font-medium">{t('admin.refused.title', 'This account is not an admin')}</h1>
      <p className="text-[13px] text-fg-dim max-w-sm">
        {data?.user.email
          ? t('admin.refused.as', 'You are signed in as {email}. Sign in with an admin account to open this page.').replace('{email}', data.user.email)
          : t('admin.refused.hint', 'Sign in with an admin account to open this page.')}
      </p>
      <div className="flex gap-2">
        <Button onClick={() => { resetIdentity(); void signOut().then(() => { location.href = '/login' }) }}>{t('admin.refused.switch', 'Use another account')}</Button>
        <Button variant="outline" nativeButton={false} render={<Link to="/home" />}>{t('builder.gone.home', 'Back to home')}</Button>
      </div>
    </main>
  )
}
