import { z } from 'zod'

/**
 * The interface, drawn before it is written.
 *
 * A first build is minutes of code, and until it runs there is nothing of it to look at. A sketch
 * is a few hundred tokens: which pages, and what is on them. The chat streams a call's arguments as
 * they are typed, so the preview pane draws it block by block, seconds after the turn starts, and
 * the real app takes its place once it works.
 *
 * Deliberately flat. Every block is a kind and its labels, with no nesting and no unions: a half
 * written call is then still a drawable one, and gateways that reject `anyOf` in a schema take it.
 */
export const sketchInput = z.object({
  pages: z.array(z.object({
    title: z.string().describe('The page name as the navigation shows it.'),
    file: z.string().describe('The source file you will write this page in, e.g. src/pages/CustomersPage.tsx.'),
    description: z.string().optional().describe('One short line under the title.'),
    action: z.string().optional().describe('Label of the main button, e.g. "New customer".'),
    blocks: z.array(z.object({
      type: z.enum(['stats', 'table', 'board', 'form']),
      title: z.string().optional(),
      labels: z.array(z.string()).describe('stats: metric names. table: column headers. board: column names (the states). form: field labels.'),
    })).min(1),
  })).min(1),
})
export type Sketch = z.infer<typeof sketchInput>

export const SKETCH_DESCRIPTION = 'Show the user the pages you are about to build, as a sketch in the preview, before writing any code. Once, on the first build only. Takes a moment and changes nothing in the app.'

/** Only told to a turn that can still be the app's first build; the tool is absent otherwise. */
export const SKETCH_INSTRUCTIONS = `

This app has no interface yet. When this turn builds one:
- After the tables exist and before writing or handing off any code, call sketch_app once with the pages you will build. The user watches it appear while they wait, so keep it short: 1-5 pages, 1-3 blocks each, labels in the user's language, matching the real fields and select options.
- Then build what you sketched: the same pages in the same order, each in the file you named, with the same titles and blocks. Write the first page first.
- Do not describe the sketch in prose, and do not call it for a question, for data work, or for a faithful port of an existing project.`

/** The sketch as a coding agent is told it: what the user has already been shown. */
export function sketchBrief(sketch: Sketch): string {
  const pages = sketch.pages.map((page) => {
    const blocks = page.blocks.map((b) => `  - ${b.type}${b.title ? ` "${b.title}"` : ''}: ${b.labels.join(', ')}`)
    return [`- ${page.title} (${page.file})${page.action ? `, main action "${page.action}"` : ''}`, ...blocks].join('\n')
  })
  return `The user has already been shown this sketch of the app. Build these pages, in this order, each in the file named, with these titles and blocks:\n${pages.join('\n')}`
}
