import { isStaticToolUIPart, type ToolUIPart, type UIMessage } from 'ai'
import { isDone, isFailed } from './chat-turn'

/**
 * The sketch of an app that is still being written, read off the turn writing it.
 *
 * `sketch_app` carries the pages; its arguments are drawn as they stream, so everything here takes
 * half of a call as readily as a whole one: a missing title, a block with no labels yet, a list
 * whose last entry has only just begun.
 */

export type BlockType = 'stats' | 'table' | 'board' | 'form'
export type SketchBlock = { type: BlockType; title: string; labels: string[] }
export type PageStatus = 'waiting' | 'writing' | 'done'
export type SketchPage = { title: string; file: string; description: string; action: string; blocks: SketchBlock[]; status: PageStatus }
export type AppSketch = {
  /** The call that drew it: a second sketch is another one. */
  id: string
  pages: SketchPage[]
  /** Its arguments are still arriving. */
  drawing: boolean
  /** The app itself can be looked at now... */
  ready: boolean
  /** ...at this address, when that is before the turn is over. Afterwards the preview finds its own. */
  previewUrl: string
}

/** A file step of the sandbox's coding agent, as its activity stream tells it. */
export type FileStep = { tool: string; path?: string; status: string }

/**
 * What the coding agent has done to each file, kept across its reports. A report is a window: only
 * the last few steps, and none at all with a path right after a reconnect, so a file missing from
 * one has not gone back to unwritten. `typing` is the file whose contents are arriving now, which
 * is not a step until all of them have.
 */
export function mergeSteps(seen: FileStep[], report: FileStep[], typing?: string): FileStep[] {
  const byPath = new Map(seen.map((s) => [s.path, s]))
  const writes = report.filter((s) => s.path && BORIS_WRITES.has(s.tool))
  for (const s of writes) byPath.set(clean(s.path!), { tool: s.tool, path: clean(s.path!), status: s.status })
  if (typing && !byPath.has(clean(typing))) byPath.set(clean(typing), { tool: 'write', path: clean(typing), status: 'running' })
  return [...byPath.values()]
}

const BLOCKS = new Set<string>(['stats', 'table', 'board', 'form'])
const WRITES = new Set(['tool-write_app_file', 'tool-edit_app_file', 'tool-edit_app_files'])
const BORIS_WRITES = new Set(['write', 'edit', 'multiedit'])
// What one screen can hold. The model is asked for less; this is for when it does not listen.
const MAX_PAGES = 8, MAX_BLOCKS = 5, MAX_LABELS = 8

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {})
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const clean = (path: string) => path.replace(/^(\/workspace\/app\/|\.\/)/, '')

function pagesOf(input: unknown): Omit<SketchPage, 'status'>[] {
  return list(obj(input).pages).slice(0, MAX_PAGES).map(obj).filter((p) => str(p.title)).map((p) => ({
    title: str(p.title), file: clean(str(p.file)), description: str(p.description), action: str(p.action),
    // A half-typed kind ("tab") is not one yet; it is drawn a moment later, when it is.
    blocks: list(p.blocks).map(obj).filter((b) => BLOCKS.has(str(b.type))).slice(0, MAX_BLOCKS).map((b) => ({
      type: b.type as BlockType, title: str(b.title), labels: list(b.labels).map(str).filter(Boolean).slice(0, MAX_LABELS),
    })),
  }))
}

const writtenBy = (p: ToolUIPart): string[] => {
  const input = obj(p.input)
  return (Array.isArray(input.files) ? input.files.map((f) => str(obj(f).path)) : [str(input.path)]).filter(Boolean).map(clean)
}

/** Where the app is running, from a call that has just seen it work: a build, or a page check that passed. */
const workingAt = (p: ToolUIPart): string => {
  if (p.state !== 'output-available') return ''
  const out = obj(p.output)
  const seen = p.type === 'tool-edit_app' || p.type === 'tool-check_app_preview' ? out
    : p.type === 'tool-edit_app_files' ? obj(list(out.checks).map(obj).find((c) => c.command === 'open preview')) : {}
  return seen.ok === true ? str(seen.previewUrl) : ''
}

/**
 * The latest sketch in a message, or null when it holds none, or none worth showing any more.
 * `live` is whether the turn is still going; `steps` are the coding agent's, while it is running.
 */
export function sketchOf(message: UIMessage | undefined, live: boolean, steps: FileStep[] = []): AppSketch | null {
  if (message?.role !== 'assistant') return null
  const parts = message.parts.filter(isStaticToolUIPart) as ToolUIPart[]
  const at = parts.findLastIndex((p) => p.type === 'tool-sketch_app' && p.state !== 'output-error')
  if (at < 0) return null
  const drawn = parts[at], after = parts.slice(at + 1)
  const pages = pagesOf(drawn.input)

  const writing = new Set<string>(), written = new Set<string>()
  for (const p of after) {
    if (!WRITES.has(p.type)) continue
    const failed = new Set(list(obj(p.output).files).map(obj).filter((f) => f.ok === false).map((f) => clean(str(f.path))))
    for (const path of writtenBy(p)) {
      if (!isDone(p)) writing.add(path)
      // One bad edit fails its own file, not the ones it was sent along with.
      else if (p.type === 'tool-edit_app_files' ? p.state === 'output-available' && !failed.has(path) : !isFailed(p)) written.add(path)
    }
  }
  for (const s of steps) {
    if (!s.path || !BORIS_WRITES.has(s.tool)) continue
    if (s.status === 'running') writing.add(clean(s.path))
    else if (s.status === 'done') written.add(clean(s.path))
  }
  const built = after.some((p) => p.type === 'tool-edit_app' && p.state === 'output-available' && !isFailed(p))
  const wrote = built || written.size > 0
  // A turn that ended without writing anything has no app to wait for.
  if (!live && !wrote) return null

  const previewUrl = after.map(workingAt).findLast(Boolean) ?? ''
  return {
    id: drawn.toolCallId,
    drawing: drawn.state === 'input-streaming',
    ready: !!previewUrl || !live,
    previewUrl,
    pages: pages.map((page) => ({
      ...page, status: writing.has(page.file) ? 'writing' : built || written.has(page.file) ? 'done' : 'waiting',
    })),
  }
}

/** The page to look at when nobody has picked one: where the work is. */
export function activePage(sketch: AppSketch): number {
  if (sketch.drawing) return Math.max(0, sketch.pages.length - 1)
  const writing = sketch.pages.findIndex((p) => p.status === 'writing')
  if (writing >= 0) return writing
  const next = sketch.pages.findIndex((p) => p.status === 'waiting')
  return next >= 0 ? next : 0
}
