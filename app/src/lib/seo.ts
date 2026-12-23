import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { usd } from '@lovbase/core/billing'
import { BUILD_SERVICE } from '@lovbase/core/build-requests'
import { OFFERED_PLANS, PLANS } from '@lovbase/core/plans'
import { teamKinds, type TeamKind } from '@lovbase/core/teams'
import { listedTemplates, type Template } from '@lovbase/core/templates'
import type { Locale } from './i18n'
import { GITHUB_URL } from './github'
import { localeFromCookie, localeFromValue } from './i18n'

export type SeoPage = 'home' | 'pricing' | 'templates' | 'builtForYou'

const serverRequest = createIsomorphicFn()
  .client(() => null)
  .server(() => getRequest())

type SeoCopy = { title: string; description: string }

const COPY: Record<SeoPage, Record<Locale, SeoCopy>> = {
  home: {
    en: {
      title: 'Lovbase · Open-source AI app builder for startups',
      description:
        'Turn a sentence or a spreadsheet into the tool your startup runs on: customers, feedback, investors, hiring. Open source, free to start, no per-seat pricing.',
    },
    zh: {
      title: 'Lovbase · 给创业团队的开源 AI 应用搭建工具',
      description: '一句话或一张表格，就能做出创业团队每天在用的工具：客户、反馈、投资人、招聘。代码开源，免费开始，不按人头收费。',
    },
  },
  pricing: {
    en: {
      title: `Pricing: free, or $${PLANS.pro.price} a month for the whole team · Lovbase`,
      description:
        `Build apps for your startup from $0. Pro is $${PLANS.pro.price} a month with ${usd(PLANS.pro.credits)} of usage included and no limit on people, projects or apps. Past that, pay for what you use, up to a limit you set.`,
    },
    zh: {
      title: `价格：免费开始，Pro 每月 $${PLANS.pro.price}，整个团队可用 · Lovbase`,
      description: `创业团队 $0 起步，Pro 每月 $${PLANS.pro.price}，含 ${usd(PLANS.pro.credits)} 用量，人数、项目和应用都不限。超出部分用多少付多少，上限由你设定。`,
    },
  },
  templates: {
    en: {
      title: 'App templates for startups: CRM, helpdesk, hiring · Lovbase',
      description:
        'Working CRM, helpdesk, hiring and project apps for startups. Try one with sample data, then make it yours.',
    },
    zh: {
      title: '创业团队应用模板：CRM、工单、招聘 · Lovbase',
      description: '给创业团队用的 CRM、工单、招聘和项目应用。带示例数据，先试用，再改成你自己的。',
    },
  },
  builtForYou: {
    en: {
      title: `Your spreadsheet, built into an app for $${BUILD_SERVICE.price} · Lovbase`,
      description: `Tell us about the spreadsheet your startup runs on. We build the app and import your rows. Pay $${BUILD_SERVICE.price} once, only if you keep it.`,
    },
    zh: {
      title: `把你的表格做成应用，$${BUILD_SERVICE.price} 一次付清 · Lovbase`,
      description: `说说你们团队在用的那张表格，我们把应用做好，数据也导进去。先试用，决定留下再付 $${BUILD_SERVICE.price}。`,
    },
  },
}

const PATHS: Record<SeoPage, string> = {
  home: '/',
  pricing: '/pricing',
  templates: '/templates',
  builtForYou: '/built-for-you',
}

/** One page per kind of team (core/src/teams.ts). */
export const teamPath = (id: string) => `/for/${id}`

/** Every built-in template has a page of its own, so each one can be linked, shared and indexed. */
export const templatePath = (id: string) => `/templates/${id}`

/** Social cards cannot show an SVG, so a vector cover falls back to the site image. */
export function templateImage(template: Pick<Template, 'cover'>): string {
  return /\.(png|jpe?g|webp)$/i.test(template.cover) ? template.cover : '/og-image.png'
}

export function templateCopy(template: Template, locale: Locale): SeoCopy {
  return locale === 'zh'
    ? {
        title: `${template.name.zh} · Lovbase 应用模板`,
        description: `${template.description.zh} 免费的 Lovbase 应用模板，自带真实的数据库与示例数据。`,
      }
    : {
        title: `${template.name.en} · Lovbase templates`,
        description: `${template.description.en} A free Lovbase template with its own database and sample data.`,
      }
}

function requestLocale(): Locale {
  if (typeof window !== 'undefined') {
    return localeFromUrl(new URL(window.location.href), document.cookie, null)
  }
  try {
    const request = serverRequest()
    if (!request) return 'en'
    return localeFromUrl(
      new URL(request.url),
      request.headers.get('cookie'),
      request.headers.get('accept-language'),
    )
  } catch {
    return 'en'
  }
}

function explicitRequestLocale(): Locale | null {
  try {
    const url = typeof window !== 'undefined' ? new URL(window.location.href) : new URL(serverRequest()!.url)
    return localeFromValue(url.searchParams.get('lang'))
  } catch {
    return null
  }
}

export function localeFromUrl(
  url: URL | string,
  cookie: string | null = null,
  acceptLanguage: string | null = null,
): Locale {
  const parsed = typeof url === 'string' ? new URL(url) : url
  return localeFromValue(parsed.searchParams.get('lang')) ?? localeLocaleFromHeaders(cookie, acceptLanguage)
}

function localeLocaleFromHeaders(cookie: string | null, acceptLanguage: string | null): Locale {
  return localeFromCookie(cookie) ?? ((acceptLanguage ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en')
}

function requestOrigin(): string {
  if (typeof window !== 'undefined') return window.location.origin
  try {
    return new URL(serverRequest()!.url).origin
  } catch {
    return 'http://localhost:3008'
  }
}

export function canonicalUrl(path: string, locale: Locale, origin = requestOrigin()): string {
  const url = new URL(path, origin)
  if (locale === 'zh') url.searchParams.set('lang', 'zh')
  else url.searchParams.delete('lang')
  return url.href
}

/**
 * What the structured data of a page is built from: the language it is rendered in, the language
 * its URLs are canonical for (English unless `?lang=zh` is explicit) and the site origin.
 */
type GraphContext = { locale: Locale; urlLocale: Locale; origin: string }

export function siteGraph({ locale, urlLocale, origin }: GraphContext) {
  const url = canonicalUrl('/', urlLocale, origin)
  return [
    { '@type': 'WebSite', name: 'Lovbase', url, inLanguage: locale === 'zh' ? 'zh-CN' : 'en' },
    {
      '@type': 'SoftwareApplication',
      name: 'Lovbase',
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      url,
      description: COPY.home[locale].description,
      // Straight from the plan table, so a price change cannot leave a stale one in search results.
      license: 'https://www.gnu.org/licenses/agpl-3.0.html',
      sameAs: GITHUB_URL,
      offers: OFFERED_PLANS.map((id) => PLANS[id]).map((plan) => ({ '@type': 'Offer', name: plan.name, price: String(plan.price), priceCurrency: 'USD' })),
    },
  ]
}

export const teamCopy = (kind: TeamKind, locale: Locale): SeoCopy => ({
  title: `${kind.headline[locale]} · Lovbase`,
  description: kind.summary[locale],
})

export function teamGraph(kind: TeamKind, { locale, urlLocale, origin }: GraphContext) {
  const page = canonicalUrl(teamPath(kind.id), urlLocale, origin)
  return [
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Lovbase', item: canonicalUrl('/', urlLocale, origin) },
        { '@type': 'ListItem', position: 2, name: kind.name[locale], item: page },
      ],
    },
    { '@type': 'WebPage', name: kind.headline[locale], description: kind.summary[locale], url: page, inLanguage: locale === 'zh' ? 'zh-CN' : 'en' },
  ]
}

/** The gallery as a list, so a search engine knows the pages below it belong together. */
export function templateListGraph({ locale, urlLocale, origin }: GraphContext) {
  return [
    {
      '@type': 'ItemList',
      name: COPY.templates[locale].title,
      itemListElement: listedTemplates.map((template, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: template.name[locale],
        url: canonicalUrl(templatePath(template.id), urlLocale, origin),
      })),
    },
  ]
}

export function templateGraph(template: Template, { locale, urlLocale, origin }: GraphContext) {
  const page = canonicalUrl(templatePath(template.id), urlLocale, origin)
  return [
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Lovbase', item: canonicalUrl('/', urlLocale, origin) },
        {
          '@type': 'ListItem',
          position: 2,
          name: locale === 'zh' ? '应用模板' : 'Templates',
          item: canonicalUrl('/templates', urlLocale, origin),
        },
        { '@type': 'ListItem', position: 3, name: template.name[locale], item: page },
      ],
    },
    {
      '@type': 'SoftwareApplication',
      name: template.name[locale],
      description: template.description[locale],
      url: page,
      image: new URL(templateImage(template), origin).href,
      applicationCategory: template.categoryId === 'games' ? 'GameApplication' : 'BusinessApplication',
      operatingSystem: 'Web',
      // Every template can be remixed on the free plan.
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    },
  ]
}

type HeadInput = {
  path: string
  copy: (locale: Locale) => SeoCopy
  /** Site-relative image for the social card. */
  image?: string
  graph?: (context: GraphContext) => object[]
}

function headFor({ path, copy, image = '/og-image.png', graph }: HeadInput) {
  const locale = requestLocale()
  const urlLocale = explicitRequestLocale() ?? 'en'
  const origin = requestOrigin()
  const text = copy(locale)
  const canonical = canonicalUrl(path, urlLocale, origin)
  const english = canonicalUrl(path, 'en', origin)
  const chinese = canonicalUrl(path, 'zh', origin)
  const imageUrl = new URL(image, origin).href
  const localeTag = locale === 'zh' ? 'zh_CN' : 'en_US'
  const alternateLocale = locale === 'zh' ? 'en_US' : 'zh_CN'
  const nodes = graph?.({ locale, urlLocale, origin })

  return {
    meta: [
      { title: text.title },
      { name: 'description', content: text.description },
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: 'Lovbase' },
      { property: 'og:locale', content: localeTag },
      { property: 'og:locale:alternate', content: alternateLocale },
      { property: 'og:title', content: text.title },
      { property: 'og:description', content: text.description },
      { property: 'og:url', content: canonical },
      { property: 'og:image', content: imageUrl },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: text.title },
      { name: 'twitter:description', content: text.description },
      { name: 'twitter:image', content: imageUrl },
    ],
    links: [
      { rel: 'canonical', href: canonical },
      { rel: 'alternate', hrefLang: 'en', href: english },
      { rel: 'alternate', hrefLang: 'zh-CN', href: chinese },
      { rel: 'alternate', hrefLang: 'x-default', href: english },
    ],
    scripts: nodes
      ? [
          {
            type: 'application/ld+json',
            children: JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes }),
          },
        ]
      : undefined,
  }
}

const PAGE_GRAPHS: Partial<Record<SeoPage, (context: GraphContext) => object[]>> = {
  home: siteGraph,
  templates: templateListGraph,
}

export function seoHead(page: SeoPage) {
  return headFor({ path: PATHS[page], copy: (locale) => COPY[page][locale], graph: PAGE_GRAPHS[page] })
}

export function templateHead(template: Template) {
  return headFor({
    path: templatePath(template.id),
    copy: (locale) => templateCopy(template, locale),
    image: templateImage(template),
    graph: (context) => templateGraph(template, context),
  })
}

export function teamHead(kind: TeamKind) {
  return headFor({ path: teamPath(kind.id), copy: (locale) => teamCopy(kind, locale), graph: (context) => teamGraph(kind, context) })
}

export function seoNoIndex(title: string) {
  return { meta: [{ title }, { name: 'robots', content: 'noindex,nofollow' }] }
}

export function publicSitemapPaths(origin: string): string[] {
  const paths = [...Object.values(PATHS), ...teamKinds.map((kind) => teamPath(kind.id)), ...listedTemplates.map((template) => templatePath(template.id))]
  return paths.flatMap((path) => [canonicalUrl(path, 'en', origin), canonicalUrl(path, 'zh', origin)])
}
