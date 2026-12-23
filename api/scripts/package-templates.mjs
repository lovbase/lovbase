// Runs at build time. Runtime never reads a source checkout or the developer's filesystem.
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { watch } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { buildInkwaveUI } from './build-inkwave-ui.mjs'
const root = fileURLToPath(new URL('../../', import.meta.url))
async function tree(dir, prefix = '') {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git'].includes(entry.name) || entry.name.startsWith('.env'))
      continue
    const rel = path.posix.join(prefix, entry.name)
    if (entry.isDirectory()) files.push(...(await tree(path.join(dir, entry.name), rel)))
    else {
      const bytes = await readFile(path.join(dir, entry.name))
      const binary = !isUtf8(bytes) || /\.(png|jpe?g|webp|gif|ico|woff2?|zip|glb|mp3|mp4|ogg|wav)$/i.test(rel)
      files.push({
        path: rel,
        content: bytes.toString(binary ? 'base64' : 'utf8'),
        ...(binary ? { encoding: 'base64' } : {}),
      })
    }
  }
  return files
}
const definitions = [
  { id: 'inventory', title: 'Inventory', endpoint: 'inventory' },
  { id: 'product-3d', title: '3D Product Studio', endpoint: 'product-3d' },
  { id: 'inkwave', title: 'INKWAVE', static: true },
  {
    id: 'ledger',
    title: 'Ledger',
    endpoint: 'ledger',
    note: 'The books are double-entry. Entries and postings are append-only, enforced by database triggers: correct a mistake with a reversing entry, never by editing or deleting rows. Each entry must have at least two postings whose base_cents sum to zero; the database checks this at commit. Amounts are integer cents.',
  },
  {
    id: 'crm',
    title: 'Sales Pipeline CRM',
    sql: true,
    note: 'The database owns the pipeline bookkeeping: a trigger writes deal_stage_history whenever a deal is created or changes stage (clients cannot insert or edit history rows), and another sets probability to 100 or 0 and stamps closed_on when a deal is won or lost, clears closed_on and lost_reason when it reopens, and resets probability to the stage default on a stage move. Move a deal with one UPDATE of deals.stage; amounts are integer cents, probability 0 to 100, dates YYYY-MM-DD text, and a deal\'s contact must work at its company.',
  },
  {
    id: 'projects',
    title: 'Project Board',
    sql: true,
    note: 'Database triggers assign each task its per-project number (under a lock on the project row), stamp completed_at when a task enters done and clear it when it leaves, and append status, assignee and creation events to task_events, which cannot be edited. Never write number, completed_at or task_events from the client; position is a fractional sort key within a status column.',
  },
  {
    id: 'booking',
    title: 'Bookings & Scheduling',
    sql: true,
    note: 'A trigger on bookings rejects any booking that overlaps another non-cancelled booking for the same resource (error booking_overlap; cancelling frees the slot), locking the resource row so concurrent writers cannot both win, and refuses new bookings on inactive resources or services. It also fills ends_at and price_cents from the service when an insert leaves them out. CHECK constraints keep ends_at after starts_at, statuses to confirmed/completed/cancelled/no_show, durations to 5-480 minutes in steps of 5, and money in whole cents. The SQL for every read and write is in src/domain.ts (readStatements, statementFor).',
  },
  {
    id: 'recruiting',
    title: 'Recruiting Pipeline',
    sql: true,
    note: 'Triggers stamp stage_changed_at and append every stage change to stage_events (never write that table yourself); a candidate applies to a job once and only while it is open; a hire locks the job row, fails with headcount_filled when the seats are taken and closes the job on the last seat; hired is final.',
  },
  {
    id: 'helpdesk',
    title: 'Helpdesk',
    sql: true,
    note: 'Triggers own the ticket lifecycle: response_due_at and due_at come from sla_policies (on insert, on a priority change, and when a policy changes); the first agent message stamps first_response_at and moves new to open; a customer message reopens a pending or solved ticket; solving stamps solved_at and reopening clears it; closed tickets are final and take no messages; messages are append-only and a note needs an agent. Never write those columns from the client.',
  },
]
async function packageTemplates() {
  await buildInkwaveUI()
  const base = await tree(path.join(root, 'sandbox/template'))
  // Served as a static asset, not bundled: the files run to megabytes (INKWAVE's art), and code
  // bundles have a size limit on Cloudflare. The API reads them on use (templates/registry.ts).
  const packaged = path.join(root, 'app/public/_templates')
  await mkdir(packaged, { recursive: true })
  // What an app is before anything is built in it, for turns that run on the user's own computer.
  await writeFile(path.join(packaged, 'starter.json'), JSON.stringify(base))
  for (const template of definitions) {
    const custom = await tree(path.join(root, 'templates', template.id))
    const files = new Map(base.map((f) => [f.path, f]))
    const setText = (path, content) => files.set(path, { path, content })
    for (const f of custom) {
      if (f.path === 'provenance.json') continue
      if (f.encoding === 'base64') {
        files.set(f.path, f)
        continue
      }
      const content = f.content.replaceAll(`'@lovbase/core/${template.id}'`, "'./domain'")
      if (f.path === 'package.json') {
        const original = JSON.parse(files.get('package.json').content)
        const overrides = JSON.parse(content)
        setText(
          f.path,
          JSON.stringify(
            {
              ...original,
              ...overrides,
              dependencies: {
                ...original.dependencies,
                ...overrides.dependencies,
              },
              devDependencies: {
                ...original.devDependencies,
                ...overrides.devDependencies,
              },
            },
            null,
            2,
          ) + '\n',
        )
      } else setText(f.path, content)
    }
    if (!template.static) setText(
      'src/domain.ts',
      await readFile(path.join(root, `core/src/${template.id}.ts`), 'utf8'),
    )
    setText('src/template-config.ts', "export const defaultLocale = 'en' as const\n")
    if (template.sql) setText(
      'AGENTS.md',
      `${files.get('AGENTS.md').content}\n\n## ${template.title} template\nThis bilingual template reads and writes through src/client.ts, which uses sql() from src/lib/lovbase.ts. Every write is a single statement; database triggers do the follow-on bookkeeping, so do not repeat it in the client. Keep English and Chinese UI translations together in src/labels.ts. ${template.note}\n`,
    )
    else if (!template.static) setText(
      'AGENTS.md',
      `${files.get('AGENTS.md').content}\n\n## ${template.title} template\nThis bilingual template uses the platform ${template.endpoint} API through src/client.ts for transactional business operations. Use that client for business changes; do not split an operation into separate SQL requests. Reads and other general-purpose data access may use src/lib/lovbase.ts. Keep English and Chinese UI translations together. The product studio's procedural model and material colors are intentional; preserve its editorial layout. Read-only previews may change local configuration choices but must never expose persistence commands.${template.note ? ' ' + template.note : ''}\n`,
    )
    await writeFile(path.join(packaged, `${template.id}.json`), JSON.stringify([...files.values()]))
    if (template.static) {
      const preview = path.join(root, 'app/public/templates', template.id)
      await mkdir(preview, { recursive: true })
      await cp(path.join(root, 'templates', template.id, 'public'), preview, { recursive: true })
    }
  }
}

await packageTemplates()
if (process.argv.includes('--watch')) {
  let timer
  let pending = Promise.resolve()
  const changed = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      pending = pending.then(packageTemplates).catch((error) => {
        console.error('Template packaging failed:', error)
        process.exitCode = 1
      })
    }, 150)
  }
  for (const directory of ['sandbox/template', ...definitions.map((t) => `templates/${t.id}`)]) {
    watch(path.join(root, directory), { recursive: true }, (_, filename) => {
      if (filename && !/(^|[/\\])(node_modules|dist|\.git|\.env[^/\\]*)([/\\]|$)/.test(filename))
        if (!filename.endsWith('lovbase-ui.js')) changed()
    })
  }
  for (const template of definitions.filter((t) => !t.static))
    watch(path.join(root, `core/src/${template.id}.ts`), changed)
}
