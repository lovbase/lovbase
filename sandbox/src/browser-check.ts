// What a real browser says about the app, for the agent that just changed it: a page can pass the
// typecheck and still crash the moment it renders, and nothing else in a turn would notice.
//
// Vite forwards what its pages throw to the dev server's own log, with the stack mapped back to
// the source. It does that by itself when it believes a coding agent started it, which is what
// `DEV_ENV` says — so it works for every app already out there, whatever its `vite.config.ts` holds.
import type { SandboxBackend } from './backend'

/** Environment of the dev server. `AI_AGENT` is what turns Vite's console forwarding on. */
export const DEV_ENV = { AI_AGENT: 'lovbase' }

export type BrowserError = {
  kind: 'error' | 'rejection' | 'console' | 'server'
  /** The message, then the stack inside the app and the lines around the failure when known. */
  message: string
  /** How many times it was reported, when more than once. */
  count?: number
}
/** One load of a page in a browser of ours. */
export type PageVisit = { errors: BrowserError[]; blank?: boolean }
export type PageCheck = {
  /** Whether a browser loaded the preview for this check. False means `errors` proves nothing. */
  opened: boolean
  /** Raised while that browser loaded the app as it is now. */
  errors: BrowserError[]
  /** Reported by previews people had open since the check before this one; possibly fixed by now. */
  earlier: BrowserError[]
  /** The page finished loading with nothing on it. */
  blank?: boolean
  note?: string
}

const MAX_ERRORS = 5
const MAX_MESSAGE = 1200
/** How far into the dev server's log the previous check read. In /tmp: it goes with the container. */
const MARK = '/tmp/lovbase.browser-mark'
/** Long enough for an open preview to take a hot update and report what it did. */
const SETTLE_MS = 1500

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
/** `11:49:30 AM [vite+] (client) …` — Vite+ and plain Vite, 12 and 24 hour clocks. */
const ENTRY = /^\d{1,2}:\d{2}:\d{2}(?:\s?[AP]M)? \[vite\+?\] (?:\(\w+\) )?/
const KINDS: [RegExp, BrowserError['kind']][] = [
  [/^\[Unhandled error\] /, 'error'],
  [/^\[Unhandled rejection\] /, 'rejection'],
  [/^\[console\.error\] /, 'console'],
  // One module that does not compile is logged under both names.
  [/^(?:Internal server error|Pre-transform error): /, 'server'],
]

/** The errors in a piece of the dev server's log, oldest first, repeats counted. */
export function parseDevLog(log: string): BrowserError[] {
  const entries: string[][] = []
  for (const line of log.replace(ANSI, '').split('\n')) {
    if (ENTRY.test(line)) entries.push([line.replace(ENTRY, '')])
    // Whatever came before the first entry is the tail of one, or the server's banner.
    else entries.at(-1)?.push(line)
  }
  const errors: BrowserError[] = []
  for (const lines of entries) {
    const known = KINDS.find(([re]) => re.test(lines[0]!))
    if (!known) continue
    // The frames inside React and Vite say nothing the app's own do not.
    const text = lines.filter((line) => !/^\s+(?:>|at) .*node_modules\//.test(line)).join('\n')
    errors.push({ kind: known[1], message: text.replace(known[0], '') })
  }
  return dedupe(errors)
}

function dedupe(errors: BrowserError[]): BrowserError[] {
  const seen = new Map<string, BrowserError>()
  for (const { kind, message, count = 1 } of errors) {
    const text = message.trim().slice(0, MAX_MESSAGE)
    const known = seen.get(text)
    if (known) known.count = (known.count ?? 1) + count
    else seen.set(text, { kind, message: text, ...(count > 1 ? { count } : {}) })
  }
  return [...seen.values()]
}

/** Our browser has no GPU: a 3D app fails there and nowhere else, and is not the agent's to fix. */
const noGpu = (e: BrowserError) => /webgl/i.test(e.message)

function ofTheApp(errors: BrowserError[], notes: string[]) {
  if (!errors.some(noGpu)) return errors
  notes.push('This browser has no WebGL, so 3D content could not be checked; that is not a fault in the app.')
  return errors.filter((e) => !noGpu(e))
}

/** The same check for a finished build, which has no dev server and no log: only what the browser saw. */
export async function checkBuild(url: string, visit?: (url: string) => Promise<PageVisit>): Promise<PageCheck> {
  if (!visit) return { opened: false, errors: [], earlier: [], note: 'No browser is available here.' }
  try {
    const page = await visit(url), notes: string[] = []
    const errors = ofTheApp(dedupe(page.errors), notes)
    return { opened: true, errors: errors.slice(0, MAX_ERRORS), earlier: [], ...(page.blank ? { blank: true } : {}), ...(notes.length ? { note: notes.join(' ') } : {}) }
  } catch (e) {
    return { opened: false, errors: [], earlier: [], note: `The browser could not load the app: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/**
 * Load the preview and collect what went wrong.
 *
 * `visit` opens a browser of our own, because one can rarely be counted on: during a turn the
 * builder usually shows the last build, not the dev server, and the person may have left. Without
 * it (the Docker runner) all there is to read is what open previews reported.
 */
export async function checkPage(sb: SandboxBackend, visit?: (url: string) => Promise<PageVisit>): Promise<PageCheck> {
  const { previewUrl } = await sb.preview()
  if (!visit) await new Promise((r) => setTimeout(r, SETTLE_MS))
  const before = await sb.devLog()

  const notes: string[] = []
  let page: PageVisit | null = null
  if (visit) {
    try { page = await visit(previewUrl) }
    catch (e) { notes.push(`The browser could not load the preview: ${e instanceof Error ? e.message : String(e)}`) }
  } else notes.push('No browser is available here: only previews that people have open report errors.')
  const after = visit ? await sb.devLog() : before

  let mark = 0
  try { mark = Number(await sb.readFile(MARK)) || 0 } catch { /* first check in this container */ }
  await sb.writeFile(MARK, String(after.length))

  // A log shorter than it was belongs to a dev server started since.
  const logged = parseDevLog(after.length < before.length ? after : after.slice(before.length))
  // The log has the source positions; what the browser itself saw covers an app whose Vite is too
  // old to forward anything. A failed visit may still have logged why.
  const errors = ofTheApp(logged.length ? logged : dedupe(page?.errors ?? []), notes)
  const current = new Set(errors.map((e) => e.message))
  const earlier = parseDevLog(before.slice(mark <= before.length ? mark : 0)).filter((e) => !current.has(e.message))
  if (errors.length > MAX_ERRORS) notes.push(`${errors.length - MAX_ERRORS} more errors not shown.`)

  return {
    opened: !!page,
    errors: errors.slice(0, MAX_ERRORS),
    // The latest are the likeliest to still be true.
    earlier: earlier.slice(-MAX_ERRORS),
    ...(page?.blank ? { blank: true } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}),
  }
}
