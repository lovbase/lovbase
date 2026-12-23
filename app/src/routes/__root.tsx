import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { TanStackDevtools } from '@tanstack/react-devtools'

import appCss from '../styles.css?url'
import { TooltipProvider } from '@/components/ui/tooltip'
import { I18nProvider } from '../lib/i18n'
import { getLocale } from '../functions/locale'
import { getLayout } from '../functions/layout'
import { LayoutProvider } from '../lib/layout-context'
import { Analytics } from '../components/Analytics'
import { DialogsProvider } from '../components/Dialogs'
import { ToastProvider } from '../components/ui/toast'
import { chunkRecoveryScript } from '../lib/chunk-recovery'
import { PageScrollRestoration } from '../components/PageScrollRestoration'
import { PwaStatus } from '../components/PwaStatus'
import { CheckoutSyncProvider } from '../components/CheckoutSync'
import { localeFromValue, type Locale } from '../lib/i18n'

const rootSearch = (s: Record<string, unknown>): { lang?: Locale } => ({ lang: localeFromValue(s.lang) ?? undefined })

export const Route = createRootRoute({
  validateSearch: rootSearch,
  head: () => ({
    meta: [
      { name: 'theme-color', content: '#2f6df6' },
      // Proves ownership to Google Search Console. Public by design; removing it ends the verification.
      { name: 'google-site-verification', content: 'NVgZ8DvpMYp1BCYCR6kJSFPqp-tBcGS4rOQOFo3HeJg' },
      { name: 'apple-mobile-web-app-title', content: 'Lovbase' },
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title: 'Lovbase',
      },
    ],
    links: [
      { rel: 'manifest', href: '/manifest.webmanifest' },
      { rel: 'apple-touch-icon', sizes: '180x180', href: '/icons/apple-touch-icon.png' },
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
      // Fallback for the browsers that still do not take an SVG favicon.
      { rel: 'icon', type: 'image/png', sizes: '48x48', href: '/favicon.png' },
    ],
  }),
  // Resolved on the server from the cookie, so the document is rendered in the right language
  // rather than rendered in Chinese and corrected after hydration.
  loaderDeps: ({ search }) => ({ lang: search.lang }),
  loader: async ({ deps }) => {
    const [locale, layout] = await Promise.all([getLocale({ data: { lang: deps.lang } }), getLayout()])
    return { locale, layout }
  },
  staleTime: Infinity,
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
  const { locale, layout } = Route.useLoaderData()
  return (
    // The theme script below adds `dark` to this element before React hydrates, so the server HTML
    // and the client tree disagree on purpose. Without this, React reports it as a mismatch on
    // every single page load — and it cannot patch it up, so the warning is pure noise. The
    // alternative, rendering the theme only after mount, is the flash of the wrong colour.
    <html lang={locale === 'en' ? 'en' : 'zh-CN'} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: chunkRecoveryScript }} />
        <script dangerouslySetInnerHTML={{ __html:
          `(()=>{try{var t=localStorage.getItem('lovbase-theme');var d=t==='dark'||(t==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);if(d)document.documentElement.classList.add('dark')}catch(e){}})()`
        }} />
        <HeadContent />
      </head>
      <body>
        <I18nProvider initial={locale}><LayoutProvider value={layout}><TooltipProvider><ToastProvider><DialogsProvider><CheckoutSyncProvider>{children}</CheckoutSyncProvider><PwaStatus /></DialogsProvider></ToastProvider></TooltipProvider></LayoutProvider><Analytics /></I18nProvider>
        <TanStackDevtools
          config={{
            position: 'bottom-right',
          }}
          plugins={[
            {
              name: 'Tanstack Router',
              render: <TanStackRouterDevtoolsPanel />,
            },
          ]}
        />
        <PageScrollRestoration />
        <Scripts />
      </body>
    </html>
  )
}
