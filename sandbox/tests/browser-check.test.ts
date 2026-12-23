import { describe, expect, test } from 'bun:test'
import type { SandboxBackend } from '../src/backend'
import { checkPage, parseDevLog, type PageVisit } from '../src/browser-check'

// As Vite+ 1.4.0 writes it.
const CRASH = `11:49:30 AM [vite+] (client) [Unhandled error] TypeError: Cannot read properties of undefined (reading 'map')
 > Broken src/main.tsx:6:21
    5  |  function Broken({ rows }: { rows?: string[] }) {
    6  |    return <ul>{rows!.map((r) => <li key={r}>{r}</li>)}</ul>
       |                       ^
 > Object.react_stack_bottom_frame node_modules/react-dom/cjs/react-dom-client.development.js:25904:20
 > renderWithHooks node_modules/react-dom/cjs/react-dom-client.development.js:7662:22

`
const WARNING = '11:49:30 AM [vite+] (client) [console.warn] An error occurred in the <Broken> component.\n\nConsider adding an error boundary.\n\n'
const entry = (message: string) => `11:49:31 AM [vite+] (client) [console.error] ${message}\n`

/** A sandbox whose dev server has logged `log`; `visit` may append to it, as a real page does. */
function fixture(log = '') {
  const files = new Map<string, string>()
  const state = { log }
  const sb = {
    async readFile(path: string) {
      const value = files.get(path)
      if (value === undefined) throw new Error('missing')
      return value
    },
    async writeFile(path: string, content: string) { files.set(path, content) },
    async preview() { return { previewUrl: 'http://preview.test' } },
    async devLog() { return state.log },
  } as unknown as SandboxBackend
  const visiting = (logged: string, page: PageVisit = { errors: [] }) => async () => { state.log += logged; return page }
  return { sb, state, visiting }
}

describe('reading browser errors out of the dev server log', () => {
  test('keeps the message, the app frame and the code around it, and drops the frames inside React', () => {
    const [error, ...rest] = parseDevLog(`$ vp dev --port 5173\n${CRASH}${WARNING}`)
    expect(rest).toEqual([])
    expect(error!.kind).toBe('error')
    expect(error!.message).toStartWith("TypeError: Cannot read properties of undefined (reading 'map')\n > Broken src/main.tsx:6:21")
    expect(error!.message).toContain('rows!.map')
    expect(error!.message).not.toContain('node_modules')
  })

  test('reads plain Vite, 24 hour clocks, colours and module failures', () => {
    const red = String.fromCharCode(27) + '[31m'
    expect(parseDevLog([
      `13:05:09 [vite] (client) ${red}[Unhandled rejection] Error: nope`,
      '1:05:09 PM [vite] (client) Pre-transform error: Failed to resolve import "./gone"',
      '1:05:09 PM [vite] Internal server error: Failed to resolve import "./gone"',
      '      at transform (file:///workspace/app/node_modules/vite/dist/node/chunks/node.js:1:1)',
      '1:05:09 PM [vite] (client) hmr update /src/App.tsx',
    ].join('\n'))).toEqual([
      { kind: 'rejection', message: 'Error: nope' },
      { kind: 'server', message: 'Failed to resolve import "./gone"', count: 2 },
    ])
  })

  test('a repeated error is one error with a count', () => {
    expect(parseDevLog(entry('same').repeat(3))).toEqual([{ kind: 'console', message: 'same', count: 3 }])
  })
})

describe('checking the preview', () => {
  test('separates what the page throws now from what was reported before', async () => {
    const { sb, visiting } = fixture(entry('old'))
    const first = await checkPage(sb, visiting(CRASH))
    expect(first.opened).toBe(true)
    expect(first.errors).toHaveLength(1)
    expect(first.earlier.map((e) => e.message)).toEqual(['old'])
    // Fixed since: neither the crash nor the old report comes back.
    expect(await checkPage(sb, visiting(''))).toEqual({ opened: true, errors: [], earlier: [] })
  })

  test('uses what the browser saw when Vite is too old to forward it', async () => {
    const { sb, visiting } = fixture()
    const seen = { errors: [{ kind: 'error' as const, message: 'boom' }], blank: true }
    expect(await checkPage(sb, visiting('', seen))).toEqual({ opened: true, errors: seen.errors, earlier: [], blank: true })
  })

  test('a browser that fails is not a clean page', async () => {
    const { sb } = fixture()
    const result = await checkPage(sb, async () => { throw new Error('no browsers left') })
    expect(result.opened).toBe(false)
    expect(result.note).toContain('no browsers left')
  })

  test('without a browser, reports what open previews sent', async () => {
    const { sb } = fixture(CRASH)
    const result = await checkPage(sb)
    expect(result).toMatchObject({ opened: false, errors: [] })
    expect(result.earlier).toHaveLength(1)
  })

  test('missing WebGL is noted, not blamed on the app', async () => {
    const { sb, visiting } = fixture()
    const result = await checkPage(sb, visiting(entry('THREE.WebGLRenderer: A WebGL context could not be created.') + entry('real')))
    expect(result.errors.map((e) => e.message)).toEqual(['real'])
    expect(result.note).toContain('WebGL')
  })

  test('a restarted dev server starts a new log', async () => {
    const { sb, state, visiting } = fixture(entry('old').repeat(5))
    await checkPage(sb, visiting(''))
    state.log = entry('new')
    expect((await checkPage(sb, visiting(''))).earlier.map((e) => e.message)).toEqual(['new'])
  })
})
