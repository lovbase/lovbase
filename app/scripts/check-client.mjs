// The browser's bundle must not hold server code. When it does, the first Node built-in it touches
// throws and no page of the site hydrates, while every address still answers 200. Runs after the build.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const assets = fileURLToPath(new URL('../dist/client/assets/', import.meta.url))
// SQL that creates our own tables exists only in api/.
const SERVER = 'CREATE TABLE IF NOT EXISTS lb_'
const files = readdirSync(assets).filter((f) => f.endsWith('.js'))
if (!files.length) throw new Error(`no client bundle in ${assets}`)
const leaked = files.filter((f) => readFileSync(assets + f, 'utf8').includes(SERVER))
if (leaked.length) {
  console.error(`Server code reached the browser bundle: ${leaked.join(', ')}\nSomething in app/src uses @lovbase/api outside a server function's handler.`)
  process.exit(1)
}
console.log(`client bundle: ${files.length} files, no server code`)
