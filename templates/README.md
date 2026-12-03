# Application templates / 应用模板

`/templates` and the signed-in home page expose the bilingual catalog. A card opens a large,
read-only preview. **Use template** opens a named Remix dialog (returning here after login if
necessary). Confirmation creates an independent SQLite project database and editable source snapshot,
then opens the existing project editor. Creating a copy does not require an LLM call.

用户点击模板卡片后可浏览只读应用；点击「使用模板」、填写项目名称并确认后，进入现有编辑器。
每个副本有独立的 SQLite 数据库和源码，不会改动演示数据或其他用户的副本。

## Inventory v1

Original React/CSS implementation with Chinese/English labels and fictional sample data:

- Dashboard, searchable/filterable/paginated products, supplier directory and location hierarchy.
- Received, shipped, adjusted and transferred stock with an immutable movement history in the UI.
- Draft purchase orders, submit/cancel and partial/full receipts; receipt, balance and ledger changes
  commit together. Negative stock, overreceipt and duplicate submissions are rejected.
- Date/category/supplier/location analytics and replenishment based on recent shipments, lead time,
  reorder settings and outstanding deliveries. These suggestions are deterministic, not AI output.
- Product CSV validation/preview/import (1–500 rows, 2 MB), plus product, supplier, movement and
  analytics exports. Exports neutralize spreadsheet formulas. Product import creates new SKUs;
  it does not overwrite existing SKUs or set opening stock. Use a receipt/adjustment for stock.

首版覆盖库存总览、商品、供应商、层级库位、出入库/调拨/盘点、采购及分批收货、分析、规则补货
和 CSV 导入导出。没有团队审批、扫码、外部通知或真实 AI 分析。

## Ledger v1

Double-entry personal finance in USD, with EUR and GBP money accounts:

- Expense, income and transfer entries. Spending from a foreign account books its converted value
  against a USD category; a cross-currency transfer records what left and what actually arrived.
- Opening balances against an equity account, reversing entries instead of edits, monthly budgets,
  exchange rates that apply to new entries only, cash flow, spending breakdown, net worth and CSV export.
- The command runs inside the project's SQLite database as one idempotent transaction and refuses
  any entry whose base amounts do not sum to zero. The database enforces the rest itself: entries
  and postings are append-only (triggers, `INSERT OR REPLACE` included), postings can only be added
  to the newest entry, and a new entry cannot start until the newest one balances. SQLite has no
  commit-time triggers, so an SQL writer can leave the newest entry unbalanced; nothing else can be
  booked (commands answer `ledger_unbalanced`) until further postings balance it.

复式记账：多币种资金账户、美元收支类别、冲销而非修改、月度预算与报表。凭证只增不改由数据库触发器保证；
借贷必平由命令校验，数据库再保证除最新一笔外的凭证都已平衡且不可追加分录。

```sh
bun test api/tests/ledger.test.ts core/tests/ledger.test.ts
```

## Sales Pipeline CRM v1

An SQL-backed template (no endpoint of its own): the copy's `src/client.ts` reads with one SELECT
per table and writes with exactly one INSERT or UPDATE per action through the workspace SQL API.
The statements live in `core/src/crm.ts`, so the API tests run the same SQL through the project's
SQLite database in app scope (`ProjectDataService.query`). SQLite returns `done` as 0/1; `crmData`
turns rows into the UI's shape.

- Pipeline board with stage totals and weighted value; deals move by drag-and-drop or by the arrow
  buttons on each card (touch and keyboard), and to any stage from the deal drawer.
- Deals list with search, stage and owner filters; companies directory with contacts and deals;
  deal drawer with stage stepper, activity timeline merged with stage history, logging and tasks.
- Dashboard: open pipeline, weighted forecast, 90-day win rate, won per month, upcoming tasks,
  deals closing soon and recent stage movement. Hand-written charts, bilingual, 390px-ready.
- The database owns the bookkeeping (installed in `core/src/projectdb/templates/crm.ts`). SQLite
  cannot rewrite NEW in a BEFORE trigger, so AFTER INSERT/UPDATE triggers correct the row in place:
  they pin probability to 100/0 and stamp `closed_on` on won/lost, clear it (and `lost_reason`) on
  reopen, and reset probability to the stage default on a move. BEFORE triggers require the deal's
  contact to work at its company (`crm_contact_company`) and the AFTER UPDATE trigger refuses to
  clear a closed deal's date (`crm_closed_on_required`). The same triggers write
  `deal_stage_history` on create and on every stage change; history rows can only be written by
  them and only removed with their deal (`crm_history_is_automatic`). CHECKs cover stages,
  probability 0–100, whole non-negative cents, emails and real `YYYY-MM-DD` dates.

销售管道：看板拖拽或按钮推进阶段、商机列表、客户与联系人、跟进时间线与总览。阶段历史、
结束日期与赢/输单概率由数据库触发器维护，任何写入方式都遵守同一套规则。

```sh
(cd core && bun test tests/crm.test.ts) && (cd api && bun test tests/crm.test.ts)
```

## Project Board v1

A small product team's tracker: members, projects, tasks, comments and a trigger-written history.

- Board per project with drag-and-drop between and within status columns, plus a move menu and
  Alt + arrow keys for touch and keyboard. A move is one `UPDATE` that writes a fractional
  `position` between the new neighbours; a column whose gaps run out is spaced out in one statement.
- List with assignee, priority, status and due filters; My work (overdue first); a task drawer with
  editing, comments and activity; an overview with project progress, points completed per week for
  eight weeks, overdue work, workload and median cycle time.
- SQL-backed: no endpoint of its own. `src/client.ts` sends one SQLite statement per action through
  the workspace SQL API (`statement()` in `core/src/projects.ts`, which `api/tests/project-board.test.ts`
  runs through `ProjectDataService.query` in app scope), and the project's database does the
  bookkeeping (`core/src/projectdb/templates/projects.ts`). After each insert a trigger numbers the
  task within its project (WEB-12) as max + 1 — SQLite has one writer at a time, so concurrent
  inserts never collide — files it at the bottom of its column unless a position was given, and
  stamps `completed_at` if it starts done. Triggers stamp `completed_at` when a task enters done,
  keep it while it stays, clear it when it leaves (overwriting anything hand-written), keep number
  and project fixed (`task_identity_locked`, also for an explicit number on insert) and refuse new
  tasks in archived projects (`project_archived`). Created, status and assignee events are appended
  to `task_events` by the triggers only: the app cannot insert, edit or delete history
  (`history_append_only`); it leaves only with its task. CHECKs cover status, priority, Fibonacci
  points, due dates, names, colours and key format; the seed is written before the triggers exist.
- Reads are the SQL API's 1,000 rows per table; the seed uses about 250 history rows. SQLite
  returns `archived` as 0/1; `normalizeRow` / `normalizeData` turn it back into a boolean.

```sh
(cd core && bun test tests/projects.test.ts) && (cd api && bun test tests/project-board.test.ts)
```

项目看板：看板拖拽排序、清单筛选、我的待办、任务详情与评论、周完成估点与成员负载。任务编号、
完成时间与动态历史由数据库触发器维护，并发创建也不会重号。

## Bookings & Scheduling v1

An SQL-backed template for a small studio or clinic: people and rooms, services with durations
and prices, customers and their bookings. It has no endpoint of its own; a copy reads and writes
through the workspace SQL API with the statements in `core/src/booking.ts`.

- Day schedule (one column per person or room, click a free quarter hour to book), week view,
  a filterable bookings list with complete / no-show / cancel, customers with visit history,
  services, people, rooms and opening hours, and a dashboard: today, utilization this week,
  revenue from completed bookings, no-show rate, weekly takings and a weekday-by-hour heatmap.
- The database (the project's SQLite, installed by `core/src/projectdb/templates/booking.ts`)
  enforces no double booking. `AFTER INSERT` / `AFTER UPDATE` triggers on `bookings` reject any
  overlap with another non-cancelled booking for the same resource (`RAISE(ABORT,
  'booking_overlap')`, which reaches the app as that message); cancelling frees the slot. SQLite
  runs one writer at a time, so two concurrent writers cannot both win without any row lock.
  The same triggers fill `ends_at` and the booked `price_cents` from the service when a write
  leaves them empty, and the insert trigger refuses new bookings on a paused person, room or
  service. CHECK constraints cover statuses, end after start (`bookings_positive_length`), at
  most 12 hours (`bookings_max_length`), durations (5–480 minutes in steps of 5), whole-cent
  prices and opening hours.
- Times are stored as UTC ISO text (`2026-11-02T02:00:00.000Z`, what `toISOString` writes), so
  text order is time order; a write in another ISO form (`+08:00`, no milliseconds) is normalised
  by the triggers. They render in the browser's time zone; opening hours are local clock times.
  SQLite returns `active` as 0/1: `bookingData` in `core/src/booking.ts` turns the rows into the
  app's types, for both the client and the gallery preview. The demo studio is seeded in Shanghai
  business hours, four weeks back and two ahead.

预约排班：人员与房间分列的日程、周视图、预约列表与状态处理、客户到访记录、服务与营业时间、
经营概览。同一资源同一时段不会重复预约，由数据库触发器保证；SQLite 串行写入，并发写入也只有一个成功。

## Recruiting Pipeline v1

An applicant tracking system for a growing team, built on the shared SQL template plumbing (no
endpoint of its own; `src/client.ts` sends one statement per action through `sql()`):

- Jobs with per-stage counts, seats and days open; a drag-and-drop pipeline per job with explicit
  advance/reject controls for touch; candidate profiles with applications, scorecards and a stage
  timeline; an interview calendar with owed scorecards; funnel, time-in-stage, source and hire reports.
- The database enforces the hiring rules, as SQLite CHECKs, a unique index and triggers in the
  project's own database (`core/src/projectdb/templates/recruiting.ts`). A candidate applies to a
  job once and only while it is open. Triggers stamp `stage_changed_at` and append every change to
  `stage_events`, which no statement from outside may add to, edit or delete from (rows leave only
  with their application). A hire fails with `headcount_filled` when the seats are taken; SQLite
  runs one writer at a time, so two concurrent hires for the last seat leave exactly one. The hire
  that fills the last seat closes the job. Hires are final. Rejections are `RAISE(ABORT, '<code>')`,
  so the message the SQL API returns is the code the app's labels know.
- Timestamps are ISO 8601 text in UTC (`2026-10-01T09:30:00.000Z`); a time written in another
  format is normalized by the triggers. `opened_on` and `applied_on` are calendar days (UTC).

招聘管理：职位、拖拽流程看板、候选人档案与面试评分、漏斗与渠道报表。同一职位只能投递一次、
阶段变更自动记录、录用名额在数据库内校验（SQLite 串行写入）并在满额时自动关闭职位。


## Helpdesk v1

A SaaS support team's shared inbox. It is SQL-backed, with no endpoint of its own: a copy
reads and writes through the workspace SQL API (`src/client.ts`), one statement at a time; the
statements are built in `core/src/helpdesk.ts` (SQLite, copied into the app as `src/domain.ts`), which
the integration test runs through `ProjectDataService` in app scope. Tables, triggers, labels and the
seed are installed by `core/src/projectdb/templates/helpdesk.ts` into the project's own SQLite database.

- Inbox views (all open, unassigned, assigned to me, urgent, overdue, solved) sorted by the next SLA
  deadline, a conversation thread with customer, agent and internal-note styling, a reply/note
  composer, status, priority and assignee controls, and a customer sidebar with their other tickets.
  Customers directory; reports with 30-day volume, median first response, SLA breach rate, open work
  by status and priority, solved per agent, and editable SLA targets.
- The database runs the ticket lifecycle. `response_due_at`/`due_at` come from `sla_policies` on
  insert, on a priority change and when a policy is edited (open tickets only). The first agent
  message stamps `first_response_at` and moves new to open; a customer message reopens a pending or
  solved ticket; solving stamps `solved_at`, reopening clears it; only a solved ticket can be closed,
  and a closed one is final and takes no messages. Messages are append-only, a note needs an agent,
  and an inactive agent cannot be assigned. CHECKs cover every enumeration. Triggers raise with the
  codes the UI translates (`RAISE(ABORT, 'helpdesk_ticket_closed')` and so on), and `errorCode` maps
  SQLite's own UNIQUE/CHECK/FOREIGN KEY messages.
- Every timestamp is ISO text in one format (`2026-11-03T09:40:00.000Z`); targets are computed with
  `strftime(…, '+N minutes')`, and a write in another format SQLite can read is rewritten into it by
  the triggers. SQLite returns `agents.active` as 0/1; `decodeData` turns it into a boolean.
- SLA clocks run from creation and keep running while a ticket is pending; there is no business-hours
  calendar. The read-only demo tells time by its latest activity, so it never drifts overdue.
- The SQL API returns at most 1,000 rows per read. The client reads every customer and agent, the
  1,000 most recently active tickets and the 1,000 newest messages; when a read comes back full the
  inbox and reports say so, and an older thread shows that earlier messages were not loaded.

共享收件箱与 SLA：工单状态流转、首次响应与解决时间、SLA 截止时间都由数据库触发器维护，
客户端只写消息和工单字段。

```sh
cd core && bun test tests/helpdesk.test.ts
cd api && bun test tests/helpdesk.test.ts
```

## Implementation

| Path | Purpose |
| --- | --- |
| `core/src/templates.ts` | Versioned metadata, bilingual names and cover image |
| `core/src/inventory.ts` | Shared data contract, calculations and CSV utilities |
| `templates/inventory/src/` | Original app source, used both for preview and copied projects |
| `api/src/modules/templates/` | Trusted model, seed data, transactional Remix and inventory commands |
| `api/scripts/package-templates.mjs` | Packages the sandbox base plus inventory source into the API build |
| `app/src/components/TemplatesGallery.tsx` | Gallery, preview, login return and Remix dialog |

The packaged JSON is generated and ignored by Git. `bun run build`, `bun run dev` and `bun run test`
generate it automatically; API development also watches template changes. Direct test commands
need `node api/scripts/package-templates.mjs` first. Production bundles contain the source payload;
runtime does not depend on this checkout. Copies use the existing sandbox environment variables
and `/api/data/:workspaceId/inventory`, authenticated by the workspace token or owner session.

Remix checks the account's project limit in a platform-database transaction (they run one at a
time, so it cannot race a blank-project creation) and uses a request UUID for safe retries. Project,
app, source and provenance rows commit in that transaction; the template's tables and seed rows are
then installed into the project's own database, and a failed install takes the rows back out. The
public preview is a read-only demo project with no API token. An inventory write records its request
UUID atomically with the stock changes; repeating an identical request returns its previous result.

## Development and verification

```sh
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run lint
bun run test

bun test api/tests/templates.test.ts api/tests/ledger.test.ts core/tests/inventory.test.ts core/tests/ledger.test.ts sandbox/tests/write-file.test.ts
```

The template suites run against in-memory SQLite, with no database to provide.

For a browser check: preview in both languages → Use template → login return → change the project
name → create → editor preview → log a receipt → reload → confirm the new quantity. Test a partial
purchase receipt and mobile layout as well. Generated copies can run `bun run typecheck` and
`bun run build` inside their sandbox.

## Versioning and boundaries

Each copy records its template version and receives its own source snapshot. Updating template
source affects new copies; it never updates an existing user's app. A future database shape change
needs a new template version and a new demo identity, plus an explicit compatibility strategy for
the existing inventory API. Do not silently reseed user schemas.

Reads currently load at most 10,000 rows per table and fail explicitly above that boundary, so charts
and stock totals never silently omit rows. Larger applications should add server-side pagination
and aggregation. A copy remains a Lovbase application: its inventory client depends on the platform
API; it is not a standalone backend export. Database owners can still customize schema and data in
the editor, so changes to inventory tables must also update their API contract.

To add another template, supply catalog metadata, original UI source, a versioned schema/seeder,
source packaging and authenticated creation/operation handlers, then add isolation and lifecycle
tests. The inventory-specific endpoint is intentionally not a generic arbitrary SQL API.

## INKWAVE v1

`templates/inkwave` is a curated snapshot of project `aoug8qt4zd8l`, source version 41,
based on the MIT-licensed [inkwave-game](https://github.com/caoxing9/inkwave-game).
The original license is retained at `public/game/LICENSE`. The game, guide, touch controls,
fonts, lightmaps, vendored engine and optional LAN download are included. Environment files,
credentials and original-site canonical URLs are excluded; new copies receive their own
workspace configuration through the existing sandbox lifecycle.

This template has no business tables. Each remix still gets its own project database and editable
source. Preferences and game progress live in browser storage. Multiplayer retains the source
project's external signaling requirements; an HTTP LAN relay is not deployed by this template.

Packaging preserves binary files as base64 with an explicit encoding and counts their decoded
storage size. It also copies the static game to the generated, ignored
`app/public/templates/inkwave/` directory for the gallery preview. The preview does not contact
the source project's workspace or need a demo database. Closing the preview unmounts the game.
Both the public landing page and signed-in home show the shared catalog. Rebuild the API before
building the app so the preview assets and source payload are generated.
The lobby uses the sandbox component library's Select through a small custom-element adapter
in `public/game/src/ui/select.js`. Packaging bundles that existing component into
`public/game/vendor/lovbase-ui.js`; copied projects retain this runtime library and the editable
adapter, including keyboard navigation, accessible labels and disabled options.

## 3D Product Studio v1

The `product-3d` template is an original bilingual furniture configurator inspired by the interaction
patterns of [Muuto](https://planner.muuto.com/in-situ) and
[VividWorks](https://www.vividworks.com/demos/sofa-configurator). No third-party models or brand assets
are copied. The chair, studio lights, wood grain and fabric textures are generated in code using
Three.js, React Three Fiber and Drei; no external model, texture, font or HDR service is required.

- Configure four upholstery colors and three frame finishes, quantity, and a live USD quote.
- Save, reopen, update and delete named designs. Record inquiries and manage their status.
- Edit the built-in product and its finish names, colors, roughness, availability and prices.
- Public previews allow local configuration but expose no persistence controls. Copied projects
  use the existing workspace token/owner model. This is a workspace business template, not an
  anonymously writable storefront or a customer/merchant authorization system.
- Five visible IR tables store products, options, configurations, configuration items and inquiries.
  Prices are integer cents, quantities are integers from 1 to 1,000, and the server calculates the
  final quote. Inquiry snapshots are immutable through this API even after changing products or
  deleting designs. Disabled options remain visible in old designs but cannot be submitted again.
- `/api/data/:workspaceId/product-3d` supports authenticated reads and validated transactional
  commands, with project isolation, quota checks and atomic request-id deduplication. Retrying an
  identical write returns its previous result; reusing its ID for different input is rejected.
- A static chair illustration replaces WebGL on unsupported devices or context/render failure;
  configuration and business actions remain usable. The 3D bundle loads only when the viewer mounts.

The catalog, preview loader and trusted server registry select implementations by template ID and
version. Existing inventory v1 identities and endpoints stay compatible. Source packaging merges
per-template dependency overrides into the sandbox base and copies shared domain code locally.
Restoring a manifest installs its dependencies before marking a fresh sandbox ready; failed installs
can be retried. Template source updates affect new copies only.

Run the additional tests (in-memory SQLite, no external database):

```sh
node api/scripts/package-templates.mjs
bun test api/tests/product-3d.test.ts api/tests/templates.test.ts core/tests/product-3d.test.ts \
  sandbox/tests/template-dependencies.test.ts
```

Browser acceptance: open both gallery previews → switch finishes and language → create a named
copy → save a design → reload and reopen it → submit an inquiry → update its status → change the
product price → verify the old inquiry price is unchanged. Check a 390px viewport and a browser
without WebGL2. Run `bun run typecheck` and `bun run build` inside the copied application's sandbox
as well as the monorepo checks; a gallery-only build does not verify source packaging.

Not included: model uploads, arbitrary model mapping, payments, shopping carts, stock, AR or modular
assembly. Dataset reads use the same explicit 10,000-row-per-table boundary as the inventory template.
