import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { ArrowRight, Check } from 'lucide-react'
import { BUILD_SERVICE, buildRequestInput } from '@lovbase/core/build-requests'
import { PLANS } from '@lovbase/core/plans'
import { submitBuildRequest } from '../../functions/build-requests'
import { useT } from '../../lib/i18n'
import { track } from '../../lib/posthog'
import { Turnstile } from '../Turnstile'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Spinner } from '../ui/spinner'
import { Textarea } from '../ui/textarea'
import { Container, MarketingFooter, MarketingHeader } from './MarketingChrome'

/** For a team that wants the app and not the tool: they describe it, we build it, they pay if they keep it. */
export function BuiltForYou({ signedIn, siteKey }: { signedIn: boolean; siteKey: string | null }) {
  const t = useT()
  const fill = (s: string) => s.replace('{price}', String(BUILD_SERVICE.price))
    .replace('{rounds}', String(BUILD_SERVICE.rounds)).replace('{pro}', String(PLANS.pro.price))
  const steps = [
    { title: t('bfy.step1.title', 'Tell us what you need'),
      body: t('bfy.step1.body', 'Where it lives now, who uses it and what goes wrong. Do not send the data yet, a description is enough.') },
    { title: t('bfy.step2.title', 'We write back, then build it'),
      body: t('bfy.step2.body', 'We email you what we would build. If Lovbase is the wrong fit, we say so.') },
    { title: t('bfy.step3.title', 'Use it, then decide'),
      body: fill(t('bfy.step3.body', 'Try it with your own data. {rounds} rounds of changes are included. Pay ${price} if you keep it, nothing if you do not.')) },
  ]
  return (
    <div className="mk min-h-screen bg-panel text-fg antialiased">
      <MarketingHeader signedIn={signedIn} />
      <main>
        <Container className="pt-16 sm:pt-24 pb-20 sm:pb-28 grid lg:grid-cols-[1fr_1fr] gap-14 lg:gap-20 items-start">
          <div>
            <p className="text-[13px] text-fg-dim">{t('bfy.kicker', 'Built for you')}</p>
            <h1 className="font-serif text-[40px] sm:text-[56px] leading-[1.1] mt-4 text-balance">
              {t('bfy.title', 'Hand us your spreadsheet, get back an app')}
            </h1>
            <p className="text-[17px] sm:text-[18px] leading-[1.7] text-fg-mid mt-6 max-w-[36rem]">
              {fill(t('bfy.sub', 'Tell us what your team runs on today. We build the app, import your rows and hand it over. Use it first, and pay ${price} once if you keep it.'))}
            </p>
            <ol className="mt-12 space-y-8">
              {steps.map((s, i) => (
                <li key={s.title} className="flex gap-5">
                  <span className="font-mono text-[13px] text-fg-dim pt-1">0{i + 1}</span>
                  <div>
                    <h2 className="text-[17px] font-medium">{s.title}</h2>
                    <p className="text-[15.5px] leading-[1.7] text-fg-mid mt-1.5 max-w-[32rem]">{s.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <p className="text-[14px] leading-[1.7] text-fg-dim mt-10 max-w-[34rem]">
              {fill(t('bfy.after', 'The app lives in your own Lovbase workspace, and you can keep changing it yourself. Free covers 3 people signing in; for more, Pro is ${pro} a month for the whole team.'))}
            </p>
          </div>
          <RequestForm siteKey={siteKey} signedIn={signedIn} />
        </Container>
      </main>
      <MarketingFooter />
    </div>
  )
}

function RequestForm({ siteKey, signedIn }: { siteKey: string | null; signedIn: boolean }) {
  const t = useT()
  const send = useServerFn(submitBuildRequest)
  // One id for the life of the form: a retry after a lost answer is not a second request.
  const [id] = useState(() => crypto.randomUUID())
  const [need, setNeed] = useState(''), [email, setEmail] = useState('')
  const [captcha, setCaptcha] = useState(''), [captchaReset, setCaptchaReset] = useState(0)
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [sentTo, setSentTo] = useState('')
  const parsed = buildRequestInput.safeParse({ id, email, need })

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || !parsed.success || (siteKey && !captcha)) return
    setBusy(true); setFailed(false)
    try {
      await send({ data: { request: parsed.data, captcha } })
      track('build_request_submitted', { length: parsed.data.need.length })
      setSentTo(parsed.data.email)
    } catch {
      setFailed(true)
      setCaptchaReset((n) => n + 1)
    } finally { setBusy(false) }
  }

  const card = 'rounded-[22px] border border-edge bg-panel p-6 sm:p-8 shadow-[0_1px_2px_rgba(30,25,15,.04),0_24px_48px_-24px_rgba(30,25,15,.18)]'
  if (sentTo) return (
    <div className={card} role="status">
      <Check className="size-6 text-ok" />
      <h2 className="font-serif text-[28px] mt-4">{t('bfy.done.title', 'Got it')}</h2>
      <p className="text-[15.5px] leading-[1.7] text-fg-mid mt-2">
        {t('bfy.done.body', 'We will write back to {email}. If you want to try it yourself in the meantime, starting is free.').replace('{email}', sentTo)}
      </p>
      <Link to={signedIn ? '/home' : '/signup'} className="inline-flex items-center gap-1.5 mt-5 text-[14px] font-medium hover:text-accent transition-colors">
        {signedIn ? t('nav.workspace', 'Open workspace') : t('cta.startFree', 'Start free')} <ArrowRight className="size-3.5" />
      </Link>
    </div>
  )
  return (
    <form onSubmit={submit} className={`${card} space-y-6`}>
      <div>
        <label htmlFor="bfy-need" className="block text-[14px] font-medium mb-2">{t('bfy.form.need', 'How do you do it today, and what should it become?')}</label>
        <Textarea id="bfy-need" required minLength={20} maxLength={4000} value={need} onChange={(e) => setNeed(e.target.value)}
          aria-describedby="bfy-need-hint" className="min-h-40"
          placeholder={t('bfy.form.need.placeholder', 'Four of us track customers in a Google Sheet, about 300 rows. Nobody knows whose turn it is to follow up…')} />
        <p id="bfy-need-hint" className="text-[12.5px] text-fg-dim mt-2">{t('bfy.form.need.hint', 'At least 20 characters. Please leave out passwords and your customers’ personal details.')}</p>
      </div>
      <div>
        <label htmlFor="bfy-email" className="block text-[14px] font-medium mb-2">{t('bfy.form.email', 'Where should we reply?')}</label>
        <Input id="bfy-email" type="email" required autoComplete="email" maxLength={200} value={email}
          onChange={(e) => setEmail(e.target.value)} aria-describedby="bfy-email-hint" placeholder="you@example.com" />
        <p id="bfy-email-hint" className="text-[12.5px] text-fg-dim mt-2">{t('bfy.form.email.hint', 'Used only to answer this request.')}</p>
      </div>
      {siteKey && <Turnstile siteKey={siteKey} onToken={setCaptcha} resetKey={captchaReset} />}
      {failed && <p role="alert" className="text-[13.5px] text-destructive">{t('bfy.form.failed', 'That did not go through. What you wrote is still here, please try again.')}</p>}
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" size="lg" className="px-5" disabled={busy || !parsed.success || (!!siteKey && !captcha)}>
          {busy && <Spinner />}{busy ? t('bfy.form.sending', 'Sending…') : t('bfy.form.send', 'Send request')}
        </Button>
        <span className="text-[13px] text-fg-dim">{t('bfy.form.free', 'Nothing to pay now.')}</span>
      </div>
    </form>
  )
}
