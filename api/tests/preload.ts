import { plugin } from 'bun'
import { readFileSync } from 'node:fs'

// Production's Rspack rule imports the agent's skill Markdown as source text, not Bun's rendered
// HTML. Registered before any test file loads, so it holds whichever test imports the skills first.
plugin({ name: 'skill-markdown-source', setup(build) {
  build.onLoad({ filter: /\/agent\/skills\/.*\.md$/ }, (args) => ({ exports: { default: readFileSync(args.path, 'utf8') }, loader: 'object' }))
} })
