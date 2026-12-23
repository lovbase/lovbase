import { useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowLeft, ArrowUpRight, Menu, X } from 'lucide-react'
import { Logo } from '../Logo'
import { ThemeToggle } from '../ThemeToggle'
import { LocaleToggle } from '../LocaleToggle'
import { teamKinds } from '@lovbase/core/teams'
import { GITHUB_URL, LICENSE_NAME, LICENSE_URL } from '../../lib/github'
import { useI18n, useT } from '../../lib/i18n'
import { GitHubLink } from '../GitHubLink'

export function Container({ className = '', children }: { className?: string; children: ReactNode }) {
  return <div className={`mx-auto w-full max-w-6xl px-5 sm:px-6 ${className}`}>{children}</div>
}

export function PrimaryLink({ to, children, className = '' }: { to: '/signup' | '/pricing' | '/login'; children: ReactNode; className?: string }) {
  return (
    <Link to={to}
      className={`inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-accent text-on-accent
                  text-[13.5px] font-medium hover:bg-accent-soft transition-colors ${className}`}>
      {children}
    </Link>
  )
}

export function GhostLink({ to, children, className = '' }: { to: '/signup' | '/pricing' | '/login'; children: ReactNode; className?: string }) {
  return (
    <Link to={to}
      className={`inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg border border-edge bg-panel
                  text-[13.5px] font-medium text-fg-mid hover:text-fg hover:border-edge-strong transition-colors ${className}`}>
      {children}
    </Link>
  )
}

/** Small caps label above a section title. */
export function SectionHead({ eyebrow, title, sub, className = '' }: { eyebrow: string; title: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className={`max-w-2xl ${className}`}>
      <p className="eyebrow uppercase tracking-[.14em]">{eyebrow}</p>
      <h2 className="font-display text-[26px] sm:text-[32px] font-semibold leading-[1.2] text-balance mt-3">{title}</h2>
      {sub && <p className="text-[14.5px] leading-relaxed text-fg-mid mt-3">{sub}</p>}
    </div>
  )
}

const NAV_LINK = 'text-[13.5px] text-fg-mid hover:text-fg transition-colors'

export function MarketingHeader({ signedIn = false, showBack = false, onBack }: {
  signedIn?: boolean
  showBack?: boolean
  onBack?: () => void
}) {
  const [open, setOpen] = useState(false)
  const t = useT()
  return (
    <header className="sticky top-0 z-40 border-b border-edge/70 bg-panel/85 backdrop-blur-md supports-[backdrop-filter]:bg-panel/70">
      <Container className="h-14 flex items-center gap-7 max-sm:gap-3">
        <Link to="/" className="flex items-center gap-2.5 select-none shrink-0" aria-label={t('nav.aria.home', 'Lovbase home')}>
          <Logo size={20} />
          <span className="font-mono text-[15px] font-medium tracking-tight">lovbase</span>
        </Link>

        {showBack && (
          <button type="button" onClick={onBack} aria-label={t('pricing.back', 'Back')}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] text-fg-mid hover:text-fg hover:bg-panel-2 transition-colors cursor-pointer">
            <ArrowLeft className="size-4" />
            <span className="max-sm:hidden">{t('pricing.back', 'Back')}</span>
          </button>
        )}

        <nav className="hidden md:flex items-center gap-6" aria-label={t('nav.aria.main', 'Main navigation')}>
          <Link to="/" hash="teams" className={NAV_LINK}>{t('nav.teams', 'Who it is for')}</Link>
          <Link to="/" hash="features" className={NAV_LINK}>{t('nav.features', 'Features')}</Link>
          <Link to="/templates" className={NAV_LINK}>{t('nav.templates', 'Templates')}</Link>
          <Link to="/pricing" className={NAV_LINK}>{t('nav.pricing', 'Pricing')}</Link>
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <GitHubLink from="header" className="max-lg:hidden h-8 px-3 rounded-full border border-edge hover:border-edge-strong text-[13px]" />
          <LocaleToggle className="max-sm:hidden" seoUrl />
          <ThemeToggle />
          {signedIn ? (
            <Link to="/home"
              className="inline-flex items-center h-9 px-4 rounded-full bg-fg text-panel text-[13.5px] font-medium hover:opacity-85 transition-opacity">
              {t('nav.workspace', 'Open workspace')}
            </Link>
          ) : (
            <>
              <Link to="/login" className="hidden sm:inline-flex px-3 py-1.5 rounded-lg text-[13.5px] text-fg-mid hover:text-fg hover:bg-panel-2 transition-colors">
                {t('nav.login', 'Log in')}
              </Link>
              <Link to="/signup"
                className="inline-flex items-center h-9 px-4 rounded-full bg-fg text-panel text-[13.5px] font-medium hover:opacity-85 transition-opacity">
                {t('nav.start', 'Start building')}
              </Link>
            </>
          )}
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={t('nav.aria.menu', 'Menu')}
            className="md:hidden size-8 -mr-1 flex items-center justify-center rounded-lg text-fg-mid hover:text-fg hover:bg-panel-2 transition-colors cursor-pointer">
            {open ? <X className="size-4" /> : <Menu className="size-4" />}
          </button>
        </div>
      </Container>

      {open && (
        <div className="md:hidden border-t border-edge bg-panel">
          <Container className="py-3 flex flex-col gap-1">
            <Link to="/" hash="teams" onClick={() => setOpen(false)} className="py-2 text-[14px] text-fg-mid hover:text-fg">{t('nav.teams', 'Who it is for')}</Link>
            <Link to="/" hash="features" onClick={() => setOpen(false)} className="py-2 text-[14px] text-fg-mid hover:text-fg">{t('nav.features', 'Features')}</Link>
            <Link to="/templates" onClick={() => setOpen(false)} className="py-2 text-[14px] text-fg-mid hover:text-fg">{t('nav.templates', 'Templates')}</Link>
            <Link to="/pricing" onClick={() => setOpen(false)} className="py-2 text-[14px] text-fg-mid hover:text-fg">{t('nav.pricing', 'Pricing')}</Link>
            <Link to="/login" onClick={() => setOpen(false)} className="py-2 text-[14px] text-fg-mid hover:text-fg">{t('nav.login', 'Log in')}</Link>
            <GitHubLink from="menu" className="py-2 text-[14px]" />
            <LocaleToggle className="sm:hidden self-start mt-1" seoUrl />
          </Container>
        </div>
      )}
    </header>
  )
}

export function MarketingFooter() {
  const { locale, t } = useI18n()
  return (
    <footer className="border-t border-edge">
      <Container className="py-12">
        <div className="flex flex-col gap-10 md:flex-row md:justify-between">
          <div className="max-w-xs">
            <div className="flex items-center gap-2.5 select-none">
              <Logo size={20} />
              <span className="font-mono text-[15px] font-medium tracking-tight">lovbase</span>
            </div>
            <p className="text-[13px] leading-relaxed text-fg-dim mt-3">
              {t('footer.blurb', 'The apps your small team runs on, built from a sentence or a spreadsheet and changed whenever the work does.')}
            </p>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-10 gap-y-8 text-[13px]">
            <FooterCol title={t('footer.product', 'Product')}>
              <FooterHash hash="features">{t('nav.features', 'Features')}</FooterHash>
              <FooterTo to="/templates">{t('nav.templates', 'Templates')}</FooterTo>
              <FooterTo to="/pricing">{t('nav.pricing', 'Pricing')}</FooterTo>
            </FooterCol>
            <FooterCol title={t('footer.getStarted', 'Get started')}>
              <FooterTo to="/signup">{t('footer.signup', 'Sign up')}</FooterTo>
              <FooterTo to="/login">{t('nav.login', 'Log in')}</FooterTo>
              <li><a href={GITHUB_URL} target="_blank" rel="noreferrer" className="text-fg-mid hover:text-fg transition-colors inline-flex items-center gap-1">
                GitHub <ArrowUpRight className="size-3" />
              </a></li>
            </FooterCol>
            <FooterCol title={t('nav.teams', 'Who it is for')}>
              {teamKinds.map((kind) => (
                <li key={kind.id}><Link to="/for/$teamId" params={{ teamId: kind.id }} className="text-fg-mid hover:text-fg transition-colors">{kind.name[locale]}</Link></li>
              ))}
            </FooterCol>
          </div>
        </div>

        <div className="mt-10 pt-6 border-t border-edge flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
          <p className="text-[12px] text-fg-dim">
            © {new Date().getFullYear()} Lovbase ·{' '}
            <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="hover:text-fg underline underline-offset-4 decoration-edge-strong transition-colors">
              {t('footer.openSource', 'Open source under {license}').replace('{license}', LICENSE_NAME)}
            </a>
          </p>
          <p className="text-[12px] text-fg-dim">{t('mk.footer.tag', 'Made for small teams')}</p>
        </div>
      </Container>
    </footer>
  )
}

function FooterCol({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <p className="eyebrow uppercase tracking-[.14em] mb-3">{title}</p>
      <ul className="space-y-2.5">{children}</ul>
    </div>
  )
}

function FooterTo({ to, children }: { to: '/signup' | '/login' | '/pricing' | '/templates'; children: ReactNode }) {
  return <li><Link to={to} className="text-fg-mid hover:text-fg transition-colors">{children}</Link></li>
}

function FooterHash({ hash, children }: { hash: string; children: ReactNode }) {
  return <li><Link to="/" hash={hash} className="text-fg-mid hover:text-fg transition-colors">{children}</Link></li>
}
