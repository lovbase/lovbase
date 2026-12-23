// Which of the user's own computers answers their messages, or none for the cloud. Kept in this
// browser like the model tier, and read when a message is sent rather than held in the chat, so a
// choice made on the home page already holds for a new project's first message.
const KEY = 'lovbase:computer'

export function chosenComputer(): string | null {
  try { return localStorage.getItem(KEY) } catch { return null }
}

export function chooseComputer(id: string | null) {
  try { if (id) localStorage.setItem(KEY, id); else localStorage.removeItem(KEY) } catch { /* private mode */ }
}

/** The codes a turn on a local computer fails with, whether refused up front or lost midway. */
export function computerErrorKind(message: string): 'offline' | 'lost' | 'timeout' | null {
  const code = /\bcomputer_(offline|lost|timeout)\b/.exec(message)?.[1]
  return (code as 'offline' | 'lost' | 'timeout' | undefined) ?? null
}
