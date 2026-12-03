# @lovbase/core

**MIT.** The code that the [Lovbase](../README.md) backend, the Cloudflare worker and the UI all
share.

## Each project's database

Every Lovbase project has its own SQLite database: a Durable Object in production, a file on disk
in development, tests and self-hosting. `projectdb/` is everything that runs next to that database,
the same code in both places:

- **`projectdb/sql.ts`**: `prepare()` takes one statement with Postgres-style `$1` parameters,
  rewrites them for SQLite, rejects more than one statement and anything that reaches outside the
  database (PRAGMA, ATTACH, transactions), and classifies it as `read`, `write` or `ddl`.
- **`projectdb/database.ts`**: `ProjectDatabase` runs statements in one of two scopes. `owner`
  (the project's owner and the agent) may change the schema; `app` (a generated app) may only touch
  rows. Reads run in a rolled-back transaction and are capped at 1000 rows. `describe()` reads the
  schema back as entities (labels and select options come from the `_lovbase_meta` table), the DDL
  and per-table row counts. That description is the only schema model there is: the database is
  the source of truth, and the agent changes it with plain SQL.
- **`projectdb/local.ts`**: the engine for a file on disk (`bun:sqlite` or `node:sqlite`).

```ts
import { ProjectDatabase } from '@lovbase/core/projectdb'
import { LocalEngine } from '@lovbase/core/projectdb/local'

const db = new ProjectDatabase(new LocalEngine('project.sqlite'))
db.query('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)', [], { scope: 'owner' })
db.query('INSERT INTO notes VALUES ($1, $2)', ['n1', 'hi'], { scope: 'app' })
const { entities, ddl } = db.describe()
```

Only dependency is `zod`.

## Two notes on scope

`plans.ts` and `templates.ts` also live here; they are product data (pricing tiers, starter
templates) that both the backend and the UI need, and this is the package both already depend on.

The package is not on npm. Its `exports` point at `.ts` source, which suits the bundlers in this
repo but not a plain Node consumer; publishing would mean adding a build step first. Until then:
MIT, vendor it.
