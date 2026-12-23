import { createFileRoute } from '@tanstack/react-router'
import { BuiltForYou } from '../components/marketing/BuiltForYou'
import { authOptions, viewer } from '../functions/account'
import { seoHead } from '../lib/seo'

export const Route = createFileRoute('/built-for-you')({
  loader: async () => {
    const [v, options] = await Promise.all([viewer(), authOptions()])
    return { signedIn: v.signedIn, siteKey: options.turnstileSiteKey }
  },
  head: () => seoHead('builtForYou'),
  component: () => <BuiltForYou {...Route.useLoaderData()} />,
})
