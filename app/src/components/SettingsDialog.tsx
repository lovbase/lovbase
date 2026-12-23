import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { Building2, Cpu, CreditCard, Link2, SlidersHorizontal, User, Users, X } from 'lucide-react'
import { billingPortal, getSettings, myCredits, setSpendLimit, workspaceStorage } from '../functions'
import { usd, USAGE_PRICES } from '@lovbase/core/billing'
import { OVERAGE_APP_RESERVE, OVERAGE_LIMITS, OVERAGE_MIN_INVOICE, planOf } from '@lovbase/core/plans'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useT } from '../lib/i18n'
import { useDialogs } from './Dialogs'
import { track } from '../lib/posthog'
import { AvatarPicker } from './AvatarPicker'
import { NotificationSettings } from './BuildNotifications'
import { ThemeChoice } from './ThemeChoice'
import { LocaleToggle } from './LocaleToggle'
import { GoogleConnections } from './SheetsIntegration'
import { McpAuthorizedClients } from './McpAuthorizedClients'
import { McpDialog } from './McpDialog'
import { UpgradeButton } from './UpgradeButton'
import { ByokSettings } from './ByokSettings'
import { TeamPanel } from './TeamSettings'
import { WorkspacePanel } from './WorkspaceSettings'
import { workspaceName } from '../lib/workspace'
import { Group, Item } from './settings-rows'
import { fmtCount, fmtStorage } from './marketing/PricingCards'

export const SETTINGS_TABS = ['account', 'preferences', 'workspace', 'team', 'billing', 'model', 'integrations'] as const
export type SettingsTab = (typeof SETTINGS_TABS)[number]

const OPEN_EVENT = 'lovbase:settings'

/**
 * Settings are a dialog over whatever page you are on, not a page of their own: you open them to
 * change one thing and go back to what you were doing. Anything can open them at a tab with this.
 */
export function openSettings(tab: SettingsTab = 'account') {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { tab } }))
}

/** `/settings` and links from outside (Stripe, OAuth returns) arrive as `?settings=<tab>`. */
export function settingsUrl(tab: SettingsTab, rest = '') {
  return `/home?settings=${tab}${rest ? `&${rest}` : ''}`
}

type Data = {
  llm: Awaited<ReturnType<typeof getSettings>>
  credits: Awaited<ReturnType<typeof myCredits>>
  storage: Awaited<ReturnType<typeof workspaceStorage>>
}

/** Mounted once, in the sidebar, so every signed-in page can open it. */
export function SettingsDialog({ workspaceId, used, limit }: { workspaceId: string; used: number; limit: number | null }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<SettingsTab>('account')
  const [data, setData] = useState<Data | null>(null)
  const loadSettings = useServerFn(getSettings)
  const loadCredits = useServerFn(myCredits)
  const loadStorage = useServerFn(workspaceStorage)

  const load = useCallback(async () => {
    const [llm, credits, storage] = await Promise.all([loadSettings({ data: { workspaceId } }), loadCredits({ data: { workspaceId } }), loadStorage({ data: { workspaceId } })])
    setData({ llm, credits, storage })
  }, [loadSettings, loadCredits, loadStorage, workspaceId])

  useEffect(() => {
    const show = (next: SettingsTab) => { setTab(next); setData(null); setOpen(true); void load() }
    const onEvent = (e: Event) => show((e as CustomEvent<{ tab?: SettingsTab }>).detail?.tab ?? 'account')
    window.addEventListener(OPEN_EVENT, onEvent)
    // Arriving from a link: open, then drop the parameter so a reload does not reopen it.
    const params = new URLSearchParams(window.location.search)
    const asked = params.get('settings') as SettingsTab | null
    if (asked) {
      show(SETTINGS_TABS.includes(asked) ? asked : 'account')
      params.delete('settings')
      const q = params.toString()
      window.history.replaceState(window.history.state, '', window.location.pathname + (q ? `?${q}` : '') + window.location.hash)
    }
    return () => window.removeEventListener(OPEN_EVENT, onEvent)
  }, [load])

  const nav: { id: SettingsTab; label: string; icon: ReactNode }[] = [
    { id: 'account', label: t('settings.tab.account', 'Account'), icon: <User /> },
    { id: 'preferences', label: t('settings.tab.preferences', 'Preferences'), icon: <SlidersHorizontal /> },
    { id: 'workspace', label: t('settings.workspace', 'Workspace'), icon: <Users /> },
    { id: 'team', label: t('settings.tab.team', 'About your team'), icon: <Building2 /> },
    { id: 'billing', label: t('settings.tab.billing', 'Plan & usage'), icon: <CreditCard /> },
    { id: 'model', label: t('settings.tab.model', 'Model'), icon: <Cpu /> },
    { id: 'integrations', label: t('settings.tab.integrations', 'Integrations'), icon: <Link2 /> },
  ]
  const current = nav.find((n) => n.id === tab)!

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/40 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Popup className="fixed z-50 top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100%-2rem)] max-w-[1040px] h-[min(760px,calc(100vh-2rem))] rounded-2xl bg-panel text-fg ring-1 ring-foreground/10 shadow-2xl overflow-hidden flex max-sm:flex-col outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-[.98] data-closed:animate-out data-closed:fade-out-0">
          {/* On a phone the tabs scroll beside the close button, not under it. */}
          <div className="shrink-0 bg-ink/60 border-edge sm:border-r max-sm:border-b max-sm:pr-12">
          <nav className="sm:w-56 p-3 flex flex-col gap-1 max-sm:flex-row max-sm:overflow-x-auto">
            <DialogPrimitive.Title className="max-sm:hidden px-2.5 pt-1.5 pb-3 text-[12px] font-medium text-fg-dim">{t('settings.title', 'Settings')}</DialogPrimitive.Title>
            {nav.map((n) => (
              <button key={n.id} type="button" onClick={() => setTab(n.id)} aria-current={tab === n.id ? 'page' : undefined}
                className={`w-full max-sm:w-auto flex items-center gap-2.5 h-9 px-2.5 rounded-lg text-[13px] whitespace-nowrap transition-colors [&_svg]:size-[15px] [&_svg]:shrink-0 ${tab === n.id ? 'bg-panel text-fg font-medium shadow-[0_1px_2px_rgba(0,0,0,.06)] ring-1 ring-edge' : 'text-fg-mid hover:text-fg hover:bg-panel/70'}`}>
                {n.icon}{n.label}
              </button>
            ))}
          </nav>
          </div>
          <div className="flex-1 min-w-0 overflow-y-auto">
            <div className="max-w-[680px] px-6 sm:px-12 py-10">
              <h2 className="text-[22px] font-semibold tracking-tight mb-8">{current.label}</h2>
              {!data ? <p className="text-[14px] text-fg-dim">{t('common.loading', 'Loading…')}</p>
                : tab === 'account' ? <AccountPanel user={data.llm.user} />
                : tab === 'workspace' ? <WorkspacePanel workspace={data.llm.user.workspace} model={data.llm.effective} used={used} limit={limit} close={() => setOpen(false)} />
                : tab === 'team' ? <TeamPanel workspaceId={workspaceId} />
                : tab === 'preferences' ? <PreferencesPanel />
                : tab === 'billing' ? <BillingPanel data={data} onChange={load} close={() => setOpen(false)} />
                : tab === 'model' ? <ByokSettings llm={data.llm} onUpgrade={() => setOpen(false)} onChange={load} compact />
                : <IntegrationsPanel />}
            </div>
          </div>
          <DialogPrimitive.Close aria-label={t('common.close', 'Close')}
            className="absolute top-3 right-3 size-8 grid place-items-center rounded-lg text-fg-dim hover:text-fg hover:bg-panel-2 transition-colors cursor-pointer">
            <X className="size-4" />
          </DialogPrimitive.Close>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

function AccountPanel({ user }: { user: Data['llm']['user'] }) {
  const t = useT()
  return (
      <Group title={t('settings.profile', 'Profile')}>
        <div className="py-4"><AvatarPicker user={user} /></div>
        <Item title={t('account.name', 'Name')}>{user.name || '—'}</Item>
        <Item title={t('account.email', 'Email')}>{user.email}</Item>
      </Group>
  )
}

function PreferencesPanel() {
  const t = useT()
  return (
    <>
      <Group title={t('settings.appearance', 'Appearance')}>
        <Item title={t('settings.theme', 'Theme')}><ThemeChoice /></Item>
        <Item title={t('settings.language', 'Language')}><LocaleToggle /></Item>
      </Group>
      <Group title={t('settings.notifications', 'Notifications')}>
        <Item title={t('notifications.desktop', 'Push notifications')} hint={t('settings.pushHint', 'When a build finishes, even with the page closed.')}><NotificationSettings bare /></Item>
      </Group>
    </>
  )
}

const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1)

const DATA_API_ROWS = [
  { key: 'requests', label: 'dataApi.requests', fallback: 'Calls' },
  { key: 'rowsWritten', label: 'dataApi.rowsWritten', fallback: 'Rows written' },
  { key: 'rowsRead', label: 'dataApi.rowsRead', fallback: 'Rows read' },
] as const

/** What each kind of charge is called. Anything not listed is a turn in the chat. */
const kindLabel = (t: ReturnType<typeof useT>, kind: string) =>
  kind === 'build_app' ? t('account.kind.build', 'Interface builds')
  : kind === 'composio' ? t('account.kind.composio', 'Composio usage')
  : kind === 'data_api' ? t('account.kind.dataApi', 'App traffic')
  : kind === 'storage' ? t('account.kind.storage', 'Storage')
  : t('account.kind.chat', 'Chat')

function Bar({ pct }: { pct: number }) {
  return <div className="h-1.5 rounded-full bg-panel-2 overflow-hidden"><div className="h-full bg-fg transition-[width]" style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} /></div>
}

function BillingPanel({ data, onChange, close }: { data: Data; onChange: () => Promise<void>; close: () => void }) {
  const t = useT()
  const dialogs = useDialogs()
  const portal = useServerFn(billingPortal)
  const { balance: b, rows, grants, billing, subscription } = data.credits
  const { workspace } = data.llm.user
  const workspaceId = workspace.id
  const owner = workspace.role === 'owner'
  const spec = planOf(workspace.plan)
  const paid = workspace.plan !== 'free'
  const byKind = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] ?? 0) + r.credits }), {})
  const fail = (e: unknown) => dialogs.alert({ title: t('dialog.error', 'Something went wrong'), description: e instanceof Error ? e.message : String(e) })
  const openPortal = () => portal({ data: { workspaceId } }).then((r) => { location.href = r.url }).catch(fail)
  const included = t('account.includedPerMonth', '{n} of usage a month').replace('{n}', usd(b.included))

  return (
    <>
      <p className="-mt-5 mb-8 text-[13px] text-fg-dim">{t('billing.workspaceNote', 'For {name}. Everyone in it shares this plan and its usage; there is no charge per person.').replace('{name}', workspaceName(workspace, t))}
        {!owner && <> {t('billing.ownersOnly', 'Only its owners can change billing.')}</>}</p>
      <Group title={t('settings.plan', 'Plan')}>
        <Item title={<span className="font-medium">{spec.name}</span>}
          hint={paid
            ? <>${subscription.interval === 'year' ? spec.yearlyPrice * 12 : spec.price}{subscription.interval === 'year' ? t('billing.perYear', '/year') : t('account.perMonth', '/mo')} · {included}
              {subscription.paidUntil && <> · {subscription.cancelAtPeriodEnd || subscription.status === 'canceled' ? t('billing.endsOn', 'Available until') : t('billing.paidUntil', 'Paid through')} {subscription.paidUntil.slice(0, 10)}</>}</>
            : workspace.personal ? <>{included} · {t('account.freeNeverBills', 'never a bill')}</>
            : t('workspace.needsPlan', 'Building in this workspace starts with Pro.')}>
          <span className="flex items-center gap-4">
            <Link to="/pricing" onClick={close} className="text-[13px] text-fg-mid hover:text-fg">{t('account.comparePlans', 'Compare plans')}</Link>
            {!owner ? null : billing.enabled && subscription.hasCustomer
              ? <Button variant="outline" size="sm" onClick={openPortal}>{t('account.manage', 'Manage subscription')}</Button>
              : <UpgradeButton workspace={workspace} source="settings" className="inline-flex items-center h-8 px-3.5 rounded-lg bg-accent text-on-accent text-[13px] font-medium">{t('nav.upgradePlan', 'Upgrade plan')}</UpgradeButton>}
          </span>
        </Item>
        {['past_due', 'unpaid'].includes(subscription.status ?? '') && <p className="py-3 text-[13px] text-red-500">{t('billing.pastDue', 'Renewal payment failed. Update your payment method to continue.')}</p>}
      </Group>

      <Group title={t('account.usage', 'Included usage')}>
        <div className="py-4 space-y-3">
          <div className="flex items-baseline justify-between gap-4">
            <p className="tabular-nums"><span className="text-[24px] font-semibold tracking-tight">{usd(b.includedLeft)}</span><span className="text-[13px] text-fg-dim"> {t('account.leftOf', 'left of {n}').replace('{n}', usd(b.included))}</span></p>
            <p className="text-[13px] text-fg-dim tabular-nums">{t('account.resetsOn', 'Resets on')} {new Date(b.periodEnd).toISOString().slice(0, 10)}</p>
          </div>
          <Bar pct={b.included ? ((b.included - b.includedLeft) / b.included) * 100 : 100} />
          {Object.keys(byKind).length > 0 && <p className="text-[13px] text-fg-dim tabular-nums">
            {t('account.last30', 'Last 30 days')}: {Object.entries(byKind).map(([k, n]) => `${kindLabel(t, k)} ${usd(n)}`).join(' · ')}
          </p>}
        </div>
      </Group>

      {b.overage.available && <SpendLimit workspaceId={workspaceId} owner={owner} overage={b.overage} included={b.included} yearly={subscription.interval === 'year'} onChange={onChange} onPortal={openPortal} />}

      {/* Balance bought while packs were sold, and what we have given. It is spent before anything is billed. */}
      {(b.bonus > 0 || b.debt > 0 || grants.length > 0) && <Group title={t('account.prepaid', 'Prepaid balance')}>
        <Item title={<span className="tabular-nums">{usd(b.bonus)}</span>} hint={t('account.prepaidNote', 'Never expires. Used after the included usage and before anything is billed.')} />
        {b.debt > 0 && <output className="block py-3 text-[13px] text-amber-600 dark:text-amber-400">
          {t('refund.accountDebt', 'Refund debt: {debt}. {locked} of your prepaid balance is frozen until it is settled; write to us through Feedback. Gifted balance remains available.').replace('{debt}', usd(b.debt)).replace('{locked}', usd(b.lockedPurchased))}
        </output>}
        {grants.map((g) => (
          <p key={`${g.createdAt}-${g.credits}`} className="py-2.5 text-[13px] text-fg-dim tabular-nums">
            {new Date(g.createdAt).toISOString().slice(0, 10)} · {g.source === 'purchase' ? t('account.bought', 'Bought') : t('account.granted', 'Granted')} {usd(g.credits)}
          </p>
        ))}
      </Group>}

      <Group title={t('storage.title', 'Storage')}>
        <div className="py-4 space-y-3">
          <p className="text-[14px] tabular-nums">{mb(data.storage.used)} MB <span className="text-fg-dim">/ {(data.storage.limit / 1024 / 1024).toFixed(0)} MB</span></p>
          <Bar pct={(data.storage.used / Math.max(1, data.storage.limit)) * 100} />
          <p className="text-[13px] text-fg-dim">{!paid
            ? t('storage.note.free', 'At the limit, new data is refused and nothing is deleted. Pro includes {n}.').replace('{n}', fmtStorage(planOf('pro').storageMb))
            : t('storage.note.paid', 'Past the included amount you can keep adding data for ${price} per GB a month, counted as usage. With no usage left to spend, new data waits and nothing is deleted.').replace('{price}', USAGE_PRICES.storageGbMonth.toFixed(2))}</p>
        </div>
      </Group>

      <Group title={t('dataApi.title', 'App traffic this month')}>
        {DATA_API_ROWS.map(({ key, label, fallback }) => {
          const { used, allowed } = data.storage.dataApi
          return (
            <div key={key} className="py-3 space-y-2">
              <p className="text-[13px] flex justify-between gap-3">
                <span>{t(label, fallback)}</span>
                <span className="tabular-nums text-fg-dim">{fmtCount(used[key])} / {fmtCount(allowed[key])}</span>
              </p>
              <Bar pct={(used[key] / Math.max(1, allowed[key])) * 100} />
            </div>
          )
        })}
        <p className="py-3 text-[13px] text-fg-dim">
          {t('dataApi.note', 'Calls your apps, share links and outside agents make to their databases. Building with the agent does not count. Past the allowance your apps keep running and the rest counts as usage; they pause only when there is none left to spend.')}
        </p>
      </Group>
    </>
  )
}

/** Usage past the plan: how much of it there is this month, and the most the owner will pay for. */
function SpendLimit({ workspaceId, owner, overage, included, yearly, onChange, onPortal }: {
  workspaceId: string; owner: boolean; overage: Data['credits']['balance']['overage']; included: number; yearly: boolean; onChange: () => Promise<void>; onPortal: () => void
}) {
  const t = useT()
  const dialogs = useDialogs()
  const save = useServerFn(setSpendLimit)
  const [busy, setBusy] = useState(false)
  const name = (limit: number) => limit ? t('billing.limitPerMonth', '{n} a month').replace('{n}', usd(limit)) : t('billing.limitOff', 'Off')

  async function choose(limit: number | null) {
    if (limit === null || limit === overage.limit) return
    setBusy(true)
    try {
      await save({ data: { workspaceId, limit } })
      track('spend_limit_changed', { from: overage.limit, to: limit })
      await onChange()
    } catch (e) {
      void dialogs.alert({ title: t('dialog.error', 'Something went wrong'), description: e instanceof Error ? e.message : String(e) })
    } finally { setBusy(false) }
  }

  return (
    <Group title={t('billing.past', 'Usage past the plan')}>
      <Item title={t('billing.limit', 'Spending limit')}
        hint={overage.limit
          ? t('billing.limitHint', 'Past the included {included} you pay for what you use, up to this. Building stops there. Published apps may use up to {reserve} more, so your team is not cut off.').replace('{included}', usd(included)).replace('{reserve}', usd(OVERAGE_APP_RESERVE))
          : t('billing.limitOffHint', 'Nothing more is billed past the plan. Building stops when the included usage is gone, and so do apps past their monthly traffic.')}>
        <Select value={overage.limit} disabled={busy || !owner} onValueChange={choose}>
          <SelectTrigger aria-label={t('billing.limit', 'Spending limit')} className="min-w-36 border-edge bg-panel">
            <SelectValue>{(value: number) => name(value)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {OVERAGE_LIMITS.map((limit) => <SelectItem key={limit} value={limit} disabled={limit > overage.maxLimit}>{name(limit)}</SelectItem>)}
          </SelectContent>
        </Select>
      </Item>
      {overage.maxLimit < Math.max(...OVERAGE_LIMITS) && <p className="py-3 text-[13px] text-fg-dim">{(yearly
        ? t('billing.limitLaterYearly', 'Limits above {n} open after your first payment for usage past the plan.')
        : t('billing.limitLaterMonthly', 'Limits above {n} open after your first renewal.')).replace('{n}', usd(overage.maxLimit))}</p>}
      {(overage.limit > 0 || overage.used > 0) && <div className="py-4 space-y-3">
        <p className="text-[14px] tabular-nums">{usd(overage.used)} <span className="text-fg-dim">{overage.limit > 0 && `/ ${usd(overage.limit)} `}{t('billing.soFar', 'so far this month')}</span></p>
        <Bar pct={overage.limit ? (overage.used / overage.limit) * 100 : 100} />
        {owner && <p className="text-[13px] text-fg-dim">{yearly
          ? t('billing.whenYearly', 'Billed to your card after the month ends, once it comes to {n}. Turn on notifications in Preferences to hear before you reach the limit.').replace('{n}', usd(OVERAGE_MIN_INVOICE))
          : t('billing.whenMonthly', 'Added to your next renewal. Turn on notifications in Preferences to hear before you reach the limit.')}</p>}
      </div>}
      {overage.unpaid && <div className="py-3 flex items-center justify-between gap-4">
        <p role="alert" className="text-[13px] text-red-500">{t('billing.usageUnpaid', 'An earlier month’s usage could not be charged. Pay it to use more than the plan includes.')}</p>
        {owner && <Button variant="outline" size="sm" onClick={onPortal}>{t('billing.payInvoice', 'Pay invoice')}</Button>}
      </div>}
    </Group>
  )
}

function IntegrationsPanel() {
  const t = useT()
  const [mcpOpen, setMcpOpen] = useState(false)
  return (
    <>
      <Group title={t('settings.connections', 'Connected accounts')}>
        <Item title="Google" hint={t('settings.googleHint2', 'Google Sheets and connectors')}><GoogleConnections compact /></Item>
      </Group>
      <Group title="MCP">
        <Item title={t('settings.mcpTools', 'MCP servers')} hint={t('settings.mcpToolsHint', 'Tools Boris can call')}>
          <Button variant="outline" size="sm" onClick={() => setMcpOpen(true)}>{t('settings.manage', 'Manage')}</Button>
        </Item>
      </Group>
      <McpAuthorizedClients />
      <McpDialog open={mcpOpen} onOpenChange={setMcpOpen} initialTab="tools" returnTo="settings" />
    </>
  )
}
