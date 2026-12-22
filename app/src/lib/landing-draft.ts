import { TEAM_IDS, type TeamId } from '@lovbase/core/teams'

// What someone chose on a public page before they had an account. It waits in sessionStorage while
// they sign up, and the home page picks it up once.

const DRAFT = 'lovbase.landing-draft'
const TEAM = 'lovbase.landing-team'

export function saveLandingDraft(prompt: string, team?: TeamId) {
  try {
    if (prompt) sessionStorage.setItem(DRAFT, prompt)
    if (team) sessionStorage.setItem(TEAM, team)
  } catch { /* private mode */ }
}

export function takeLandingDraft(): { prompt: string; team: TeamId | null } {
  try {
    const prompt = sessionStorage.getItem(DRAFT) ?? ''
    const team = sessionStorage.getItem(TEAM)
    sessionStorage.removeItem(DRAFT)
    sessionStorage.removeItem(TEAM)
    return { prompt, team: TEAM_IDS.find((id) => id === team) ?? null }
  } catch {
    return { prompt: '', team: null }
  }
}
