import { ConversationService, JobRepository, ProjectsService, svc } from '@lovbase/api'

// Server only, and in a file of its own for that reason. The build drops from the browser's bundle
// what only a handler used, but a type that mentions a function (`typeof historyOf`) counts as a use:
// beside the server functions it kept this one, and with it all of `@lovbase/api`, and every page of the
// site stopped working.

/** What has happened in a project so far. */
export async function historyOf(projectId: string) {
  const [projects, conversation, jobs] = await Promise.all([svc(ProjectsService), svc(ConversationService), svc(JobRepository)])
  const [log, chat, job, legacyLive] = await Promise.all([
    projects.history(projectId), conversation.getChat(projectId), jobs.stateForProject(projectId), conversation.liveRun(projectId),
  ])
  return { log, chat, job, legacyLive }
}
export type History = Awaited<ReturnType<typeof historyOf>>
/** A project created a moment ago: known without asking. */
export const NOTHING_YET: History = { log: [], chat: [], job: null, legacyLive: null }
