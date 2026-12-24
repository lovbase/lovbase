import { UpgradeButton } from '../components/UpgradeButton'
import { CheckoutNotice } from '../components/CheckoutNotice'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { templatesFor, type TeamId } from '@lovbase/core/teams'
import { getProjects, newProject, saveTeam } from '../functions'
import { TemplatesGallery } from '../components/TemplatesGallery'
import { TeamStart } from '../components/TeamStart'
import { takeLandingDraft } from '../lib/landing-draft'
import { Sidebar } from '../components/Sidebar'
import { Logo } from '../components/Logo'
import { ProjectStarting } from '../components/ProjectStarting'
import { Composer, useTier, type ComposerMessage } from '../components/Composer'
import { stashStart } from '../lib/handoff'
import { useT } from '../lib/i18n'
import { track } from '../lib/posthog'
import { seoNoIndex } from '../lib/seo'

type T = ReturnType<typeof useT>

/** The greeting follows the clock, the way a person's would. */
function greeting(hour: number, t: T): string {
  if (hour < 5) return t('home.greeting.night', 'Up late')
  if (hour < 12) return t('home.greeting.morning', 'Good morning')
  if (hour < 14) return t('home.greeting.noon', 'Good afternoon')
  if (hour < 18) return t('home.greeting.afternoon', 'Good afternoon')
  return t('home.greeting.evening', 'Good evening')
}

/** The hour where the person is. The server's clock is in UTC, so there it is not known. */
const useHour = () => useSyncExternalStore<number | null>(() => () => {}, () => new Date().getHours(), () => null)

// The signed-in home. `/` is the public landing and redirects here for anyone with a session,
// so neither page has to render the other's shell first.
export const Route = createFileRoute('/home')({
  validateSearch: (s: Record<string, unknown>): {checkout?:string;canceled?:boolean} => ({checkout: typeof s.checkout === 'string' ? s.checkout : undefined, canceled: (s.canceled === '1' || s.canceled === 1 || s.canceled === true) ? true : undefined}),
  loader: async () => {
    try { return await getProjects() } catch { throw redirect({ to: '/login' }) }
  },
  head: () => seoNoIndex('Home · Lovbase'),
  component: HomeRoute,
})

function HomeRoute() {
  return AppHomeBody(Route.useLoaderData())
}

function AppHomeBody({ user, workspaces, projects, folders, limit, credits, tiers, team }: Awaited<ReturnType<typeof getProjects>>) {
  const router = useRouter()
  const hour = useHour()
  const create = useServerFn(newProject)
  const save = useServerFn(saveTeam)
  const t = useT()
  const [tier, pickTier] = useTier(tiers)
  const [busy, setBusy] = useState(false)
  const [limitHit, setLimitHit] = useState(false)
  const [failed, setFailed] = useState(false)
  /** What was sent, while its project is being created: the page is already drawn as that project. */
  const [starting, setStarting] = useState<{ prompt: string; files: ComposerMessage['files']; since: number } | null>(null)
  // A workspace besides one's own has no free allowance, so it says so before anyone types.
  const needsPlan = user.workspace.plan === 'free' && !user.workspace.personal
  // What someone typed on the landing page before signing up. Read after mount: sessionStorage
  // does not exist on the server, and the box remounts with it via its key.
  const [draft, setDraft] = useState('')
  const [kind, setKind] = useState<TeamId | null>(team.kind)
  /** Shown at once and saved behind it. A failed save only means being asked again next time. */
  function pickKind(next: TeamId) {
    setKind(next)
    void save({ data: { workspaceId: user.workspace.id, kind: next } }).catch(() => {})
  }
  useEffect(() => {
    const landing = takeLandingDraft()
    if (landing.prompt) setDraft(landing.prompt)
    if (landing.team && !team.kind) pickKind(landing.team)
    // Once, on arrival: the draft is gone after the first read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function start(msg: ComposerMessage) {
    const p = msg.text.trim()
    if (busy) return
    const since = Date.now()
    setBusy(true)
    setFailed(false)
    // A project the plan has no room for is about to be refused, so nothing is drawn for it.
    if (!needsPlan && (limit === null || projects.length < limit)) setStarting({ prompt: p, files: msg.files, since })
    try {
      const [{ id, state }] = await Promise.all([
        create(),
        // The page's code comes down meanwhile. If it cannot, the navigation asks again and says so.
        Promise.resolve(router.loadRouteChunk(router.routesById['/projects/$projectId'])).catch(() => {}),
      ])
      track('project_created', { fromPrompt: !!p, hasFiles: msg.files.length > 0 })
      // The page opens on what this call already knows. The sidebar is the one this page has,
      // with the new project at the top: it is not on the server's list until it has a name.
      stashStart({
        projectId: id, prompt: p, files: msg.files, since, state,
        shell: { user, workspaces, projects: [{ id, folderId: null, starred: false, mine: true, maker: { name: user.name, email: user.email, image: user.image }, name: '', entities: 0, tables: [], shared: false, cover: null, updated_at: new Date().toISOString() }, ...projects], folders, limit, credits, tiers, team: { ...team, kind } },
      })
      await router.navigate({ to: '/projects/$projectId', params: { projectId: id } })
    } catch (e) {
      setStarting(null)
      setBusy(false)
      if (e instanceof Error && e.message.includes('LIMIT:')) setLimitHit(true)
      else setFailed(true)
      // The composer keeps what was typed and attached only when the submission fails.
      throw e
    }
  }

  return (
    <div className="min-h-screen bg-ink text-fg antialiased flex">
      <Sidebar user={user} workspaces={workspaces} credits={credits} projects={projects} folders={folders} used={projects.length} limit={limit} active={starting ? 'projects' : 'home'} onProject={!!starting} />

      {starting && <ProjectStarting {...starting} tiers={tiers} tier={tier} />}

      {/* One column, one question. The page used to open with a badge, a headline, a subline and a
          form; a person arriving to build something has one thing to say, and the page should be
          shaped around saying it. Everything else is quieter and lower. */}
      {/* Kept while the project is created, so a failure comes back to the message as it was. */}
      <main className={`flex-1 min-w-0 m-2 sm:ml-0 panel-card overflow-hidden flex-col relative lb-rise-slow ${starting ? 'hidden' : 'flex'}`}>
        <section className="flex-1 flex flex-col items-center justify-center px-4 sm:px-6 pt-16 pb-16 relative z-10">
          <Logo size={44} />
          {/* Held in place, unseen, until the hour is known: the server's guess wished people good night at ten in the morning. */}
          <h1 className={`font-display text-[40px] sm:text-[52px] font-medium tracking-tight leading-none mt-6 text-fg ${hour === null ? 'invisible' : ''}`}>
            {greeting(hour ?? 9, t)}{user.name ? `, ${user.name}` : ''}
          </h1>

          <div className="w-full max-w-[42rem] mt-10 text-left">
            <Composer size="lg" key={draft} initialText={draft}
              tiers={tiers} tier={tier} onTier={pickTier} listFiles={async () => []}
              placeholder={t('home.placeholder', 'Describe the app you want…')}
              status={busy ? 'submitted' : 'ready'}
              onSubmit={(msg) => start(msg)}
            />
            {failed && <p role="alert" className="mt-3 px-1 text-[12.5px] text-warn">{t('home.createFailed', 'The project could not be created. Try again; what you wrote is still here.')}</p>}
          </div>

          <TeamStart kind={kind} />

          {(limitHit || needsPlan) && (
            <div className="w-full max-w-[42rem] mt-4 flex items-center gap-4 text-left border border-accent/30 bg-accent/5 rounded-2xl px-4 py-3">
              <p className="text-[13px] text-fg-mid flex-1">{needsPlan
                ? user.workspace.role === 'owner'
                  ? t('home.needsPlan', 'This workspace has no plan yet. Subscribe to Pro to build here with your team.')
                  : t('home.needsPlanMember', 'This workspace has no plan right now. Ask one of its owners to subscribe.')
                : t('home.limit.hint', 'Your plan allows {limit} projects. Pro has no limit.').replace('{limit}', String(limit))}</p>
              <UpgradeButton workspace={user.workspace} source="home" className="px-3.5 py-1.5 bg-accent text-on-accent rounded-lg text-[12.5px] font-medium cursor-pointer shrink-0" />
            </div>
          )}

        </section>
        <CheckoutNotice sessionId={Route.useSearch().checkout} canceled={Route.useSearch().canceled} />
        <TemplatesGallery signedIn compact recommended={templatesFor(kind)} />
        <div className="dot-field absolute inset-x-0 bottom-0 h-64 pointer-events-none" aria-hidden />
      </main>
    </div>
  )
}
