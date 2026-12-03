---
name: lovbase
description: Read the Lovbase workspace schema and query its data from the sandbox; know which UI components are installed.
---

# Lovbase data access

Commands available in this sandbox (already on PATH, env already set):

- `lovbase schema` — prints `{ ir, ddl, schema }`. `ir.entities[].fields[]` has `dbName` (use in SQL), `name` (label), `type`, `options`, `linkTo`.
- `lovbase sql "select * from customers limit 5"` — runs one SQLite statement with the app's permissions: SELECT/INSERT/UPDATE/DELETE only, never schema changes. Params: `lovbase sql "select * from orders where status = \$1" '["paid"]'`. Booleans are 0/1; dates are ISO-8601 text.
- Need a new table or field? Say so in your summary — the Lovbase agent changes the schema, never the app.

Steps when building a page:
1. `lovbase schema` to learn tables and field names.
2. `lovbase sql` a couple of times to see real data shapes before writing UI.
3. In code, use `sql()` / `schema()` from `@/lib/lovbase` — same API, same permissions.
4. Build with the installed shadcn/ui components (`@/components/ui/*`), Tailwind semantic colors, lucide icons; follow AGENTS.md design rules.
5. Run `bun run build` before finishing; fix type errors.
