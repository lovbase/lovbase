import { useState } from 'react'
import { Link, createFileRoute, useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { Button, buttonVariants } from '@/components/ui/button'
import { acceptInvite, getInvite } from '../functions/workspaces'
import { Badge } from '../components/Badge'
import { Logo } from '../components/Logo'
import { memberCount } from '../components/WorkspaceSwitcher'
import { useT } from '../lib/i18n'
import { track } from '../lib/posthog'
import { workspaceName } from '../lib/workspace'

/** Where an invitation link leads. It asks before joining, and signs people in or up on the way. */
export const Route = createFileRoute('/invite/$token')({
  loader: ({ params }) => getInvite({ data: { token: params.token } }),
  component: Invite,
  // The address is the invitation, so it must not travel to other sites.
  head: () => ({ meta: [{ title: 'Join a workspace · Lovbase' }, { name: 'robots', content: 'noindex,nofollow' }, { name: 'referrer', content: 'no-referrer' }] }),
})

function Invite() {
  const t = useT()
  const router = useRouter()
  const invite = Route.useLoaderData()
  const { token } = Route.useParams()
  const accept = useServerFn(acceptInvite)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const returnTo = `/invite/${token}`

  async function join() {
    setBusy(true); setError('')
    try {
      await accept({ data: { token } })
      track('workspace_joined', {})
      await router.navigate({ to: '/home' })
      await router.invalidate()
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false) }
  }

  return (
    <main className="min-h-screen bg-ink text-fg flex items-center justify-center p-5">
      <div className="w-full max-w-md rounded-2xl border border-edge bg-panel p-7 space-y-6">
        <div className="flex items-center gap-2 font-semibold"><Logo />Lovbase</div>
        {invite.state === 'signedOut' ? <>
          <div>
            <h1 className="text-xl font-semibold">{t('invite.signedOut', 'You are invited to a workspace')}</h1>
            <p className="mt-2 text-[14px] leading-6 text-fg-mid">{t('invite.signedOutHint', 'Sign in or create an account to see it and join. Joining is free for you.')}</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link to="/signup" search={{ returnTo }} className={buttonVariants()}>{t('invite.signUp', 'Create account')}</Link>
            <Link to="/login" search={{ returnTo }} className={buttonVariants({ variant: 'outline' })}>{t('invite.logIn', 'Log in')}</Link>
          </div>
        </> : invite.state === 'gone' ? <>
          <div>
            <h1 className="text-xl font-semibold">{t('invite.gone', 'This invitation no longer works')}</h1>
            <p className="mt-2 text-[14px] leading-6 text-fg-mid">{t('invite.goneHint', 'It has expired or was replaced. Ask the person who sent it for a new link.')}</p>
          </div>
          <Link to="/home" className={buttonVariants({ variant: 'outline' })}>{t('invite.home', 'Go to Lovbase')}</Link>
        </> : <>
          <div>
            <h1 className="text-xl font-semibold break-words">{t('invite.title', 'Join {name}').replace('{name}', workspaceName(invite, t))}</h1>
            <p className="mt-2 text-[14px] leading-6 text-fg-mid break-words">{t('invite.by', '{name} invited you to build with them.').replace('{name}', invite.invitedBy)}</p>
          </div>
          <div className="flex items-center gap-3 rounded-xl border border-edge px-4 py-3">
            <Badge name={workspaceName(invite, t)} size="lg" />
            <div className="min-w-0"><p className="text-[14px] font-medium truncate">{workspaceName(invite, t)}</p><p className="text-[12.5px] text-fg-dim">{memberCount(invite.members, t)}</p></div>
          </div>
          <p className="text-[13px] leading-5 text-fg-dim break-words">{t('invite.note', 'You join as {email}. You will see and change its projects, and your work there uses its plan. The other members see your name and e-mail address.').replace('{email}', invite.email)}</p>
          {error && <p role="alert" className="text-[13px] text-warn">{error}</p>}
          <Button disabled={busy} onClick={() => void join()}>{invite.joined ? t('invite.open', 'Open workspace') : t('invite.join', 'Join workspace')}</Button>
        </>}
      </div>
    </main>
  )
}
