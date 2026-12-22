import { createFileRoute, notFound } from '@tanstack/react-router'
import { teamKindById } from '@lovbase/core/teams'
import { TeamPage } from '../components/marketing/TeamPage'
import { viewer } from '../functions/account'
import { seoNoIndex, teamHead } from '../lib/seo'

/** One public page per kind of team, each with its own title, description and breadcrumbs. */
export const Route = createFileRoute('/for/$teamId')({
  loader: async ({ params }) => {
    if (!teamKindById(params.teamId)) throw notFound()
    return { teamId: params.teamId, signedIn: (await viewer()).signedIn }
  },
  head: ({ loaderData }) => {
    const kind = teamKindById(loaderData?.teamId)
    return kind ? teamHead(kind) : seoNoIndex('Page not found · Lovbase')
  },
  component: TeamRoute,
})

function TeamRoute() {
  const { teamId, signedIn } = Route.useLoaderData()
  return <TeamPage kind={teamKindById(teamId)!} signedIn={signedIn} />
}
