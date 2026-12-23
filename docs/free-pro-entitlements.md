# Free / Pro 权益与运维 / Entitlements and operations

套餐与价格唯一来源为 `core/src/plans.ts`。服务端通过 `effectivePlan` 按已经支付的有效覆盖期判断套餐，不依赖客户端传入的套餐或仅靠 webhook 更新过期状态。

| 权益 / Entitlement | Free | Pro |
| --- | --- | --- |
| 每月用量 / Monthly usage | $0.30（30 额度） | $6（600 额度） |
| 套餐外用量 / Usage past the plan | — | 按量付费，上限可设 / Billed, up to a limit |
| 一次性欢迎用量 / One-time welcome usage | $0.70 | — |
| 模型档位 / Model tiers | 快速、标准 / Fast, Standard | 全部，含高级 / All, Advanced included |
| 项目 / Projects | 10 | 不限 / Unlimited |
| 一起搭建的人数 / People building | 1 | 不限 / Unlimited |
| 存储 / Storage | 200 MB | 含 5,000 MB，超出计入用量 / 5,000 MB included, then usage |
| 发布应用 / Published apps | 1 | 不限 / Unlimited |
| 应用数据 API(每月)/ App data API (monthly) | 5 万次调用 · 写 5 万行 · 读 2,000 万行 | 50 万次调用 · 写 20 万行 · 读 1 亿行 |
| BYOK、自选子域名、完整导出 / Exclusive capabilities | — | 支持 / Included |
| 生成队列 / Generation queue | 普通 / Standard | 优先 / Priority |

按工作区收费，不按人数。Pro $9/月或 $96/年，年付也按月提供用量。额度包与 Business 不再出售，已购买的余额仍然有效。到期不删除已有项目、数据或发布文件。超过 Free 项目、容量或发布数量限制时，限制新增、写入或再次发布；查询、删除、结构清理仍可进行。到期停用 BYOK 及完整下载；普通 SQL/源码查看编辑仍保留，但新增内容受容量限制。

## Workspaces

The workspace (`lb_workspaces`) owns projects, folders and published apps, and it is what pays: the plan, Stripe customer and subscription, allowance, prepaid balance, spending limit, storage and app traffic are all its own. There is no charge per person. What stays with a person: sign-in, notifications, Google and MCP connections, their own model key, and their computers.

- **Personal workspace**: made with the account by a trigger on `"user"`, under the person's id. It has the Free plan and the welcome credits. It is for one person until it is on Pro.
- **Other workspaces**: anyone can make one (at most three without a plan). It has no free allowance and no welcome credits, and takes projects only once it is subscribed, so making workspaces does not multiply the free plan.
- **Roles**: members build and publish. Owners also manage billing, members and the name, and delete projects. A workspace always keeps an owner; a personal one keeps the person it was made for.
- **Invitations**: a link that works for 7 days, one per workspace, for Pro only. Only its hash is stored. Removing someone also ends the link.
- **Ledger**: `lb_credits.workspace_id` is who paid and `user_id` is whose work it was; owners see 30 days of it per member.
- **From before**: `toWorkspacesBefore` and `toWorkspacesAfter` in `modules/workspaces/schema.ts` move accounts to their personal workspace once (`lb_schema_once`). The old billing columns on `"user"` are no longer read.

Plans are evaluated server-side on every protected action. Expiry preserves existing projects, data and published pages; Free limits govern growth and exclusive features stop. Annual Pro renews its credit allowance monthly. Purchased wallet credits survive plan changes.

## Usage past the plan

1 credit is $0.01, and the interface shows dollars. Every charge is paid in this order: the month's allowance, the prepaid balance (packs sold earlier, gifts), then the month's bill. What the bill cannot take stops the work.

- **Who is billed**: a Pro workspace with an `active` Stripe subscription, `lb_workspaces.spend_limit` above 0, no refund debt and no unpaid earlier month. Free, admin-made plans and `past_due` subscriptions are never billed; they stop at the allowance.
- **Limit**: one of `OVERAGE_LIMITS` ($0, $10, $20, $50, $100). Those above $20 (`OVERAGE_FIRST_LIMIT`) open once the card has paid a second time: a paid renewal (`lb_workspaces.stripe_renewed_at`), or a paid invoice with usage on it, which a yearly plan reaches first. A new subscription starts at $20, because its Checkout stated the terms (`metadata.usage`).
- **At the limit**: building stops. App traffic and storage may use `OVERAGE_APP_RESERVE` ($5) more. The part of a running request past the limit is dropped, not billed.
- **Storage**: `StorageUsageService` measures each paid workspace once per UTC day and charges the part past the plan as a thirtieth of a month (kind `storage`). A day nothing can pay for is let go, not charged later. New data is refused when nothing is left to pay with, or when a month of the stored excess would cost more than the workspace can pay in a month (allowance, prepaid balance, limit and reserve).
- **Ledger**: `lb_credits.overage_credits` says how much of a charge went on the bill; `lb_overage` has one row per workspace and billing month: `open` → `billing` → `invoiced` → `paid`, `failed` or `waived`.
- **Collecting** (`OverageService`, every minute and on `invoice.*` webhooks): a monthly plan gets one extra line on the draft of its renewal invoice (`invoice.created`). If that has not happened 72 hours after the month ended, and for every yearly plan, the month gets an invoice of its own on the subscription's card, two hours after the month ends and once it comes to $5. After a subscription ends, anything from $0.50 is invoiced and less is waived. Stripe's own retries apply; until a failed invoice is paid, nothing more is billed past the plan.
- **Refunds**: a full refund that revokes Pro waives usage that has not been invoiced yet.
- **Alerts**: a push notification at 80% and 100% of the allowance, and of the limit, once each per month. It goes to the owners who turned notifications on.

## 不亏本的保证与免费体验 / The no-loss guarantee and the free experience

成本分三层封顶，每层都有测试或硬限制：

1. **付费套餐**：满额花完时的模型、容器、存储和数据 API 成本不超过年付月收入的 35%（`planBudgetError`，`core/tests/billing.test.ts`）。额度包同理。前提是每笔成本都有计量，这部分由计费账本和对账任务保证。
2. **单个免费账号**：每月 30 额度加上存储和数据 API 的满额成本不超过 $0.50（`FREE_COGS_CEILING_USD`）；一次性欢迎额度不超过 $1（`FREE_WELCOME_CEILING_USD`）。
3. **全部免费账号合计**：`FREE_MONTHLY_BUDGET_USD`（默认 $50）。免费账号每次扣费时，把非购买额度对应的真实成本（provider 和容器的美元成本，不含加成）累加到 `lb_free_spend` 的当月行。超过预算后，免费账号的新请求返回 402 `free_budget`，界面提示下月恢复；付费账号和用自己买的额度的免费账号不受影响。这一层兜住了大量注册，按账号设的上限挡不住这种情况。设为 0 即关闭免费生成。

免费体验：

- **欢迎额度**：新的免费账号（从未扣过额度、没有任何赠送或购买、没有欠款）第一次发起工作或查看余额时，一次性获得 70 额度（`FREE_WELCOME_CREDITS`）。额度进钱包、不过期，按 `welcome:<workspaceId>` 幂等；只有个人工作区有。按 10-30 的 20 次请求样本，用标准档按整轮计费约 57 额度，所以第一个月的 100 额度足够完整做出第一个应用，再改几次。
- **档位**：免费最高到标准档（`PlanSpec.maxTier`）。请求更高档时自动降到套餐允许的最高档；平台默认是高级档时，免费用户默认用标准档。选择器里仍列出高级档，加锁并链接到价格页。如果平台只配置了高于套餐上限的档位，就用其中最便宜的一档，避免免费用户完全不能用。
- **按整轮取整**：一轮里的每个模型请求不再各自向上取整到 1 额度。改为按整轮累计未取整的额度，每个请求只付把整轮向上取整的总数推高的那一步（`runCredits`，`lb_model_requests.raw_credits`）。整轮仍然至少 1 额度，所有扣费之和正好等于总数向上取整，平台收入不会少于成本加成。同一个样本用快速档，从 20 额度降到 3。

未计入免费预算、但另有上限的：免费账号的存储和数据 API 用量（按账号封顶）；构建后约 2 分钟的容器保温时间（容器数量上限 `max_instances` 决定了全平台容器费用的上限）。

Paid plans are capped at 35% of their yearly-price revenue when fully spent; one free account at $0.50 a month plus a one-time $1 welcome; all free accounts together at `FREE_MONTHLY_BUDGET_USD` of real provider and container spend, after which free work pauses until next month while paid work and purchased credits continue. New free accounts get 70 one-time welcome credits, run up to the Standard tier, and are charged per run rather than per request, so a cheap model costs its tokens, not its rounding.

## 容量 / Storage

容量按工作区合计。

- 数据库：每个项目独立 SQLite 数据库的文件大小。每次写入或结构变更后由项目库上报，记为 `lb_storage_files` 中 `database:<projectId>` 一项。写入前检查账号容量；纯 DELETE 在超额时仍允许执行，但 SQLite 释放的页可能不会立即缩小文件；删除表/项目可直接清理。
- 文件清单：持久化源码按解码后的实际字节计量，附件（含 data URL 内联）、头像、封面、构建快照与发布文件均计入。构建和发布为独立副本，分别计量。Sheets 持久化导入快照也计入。
- 依赖、容器运行缓存、临时导出和平台日志不计入。
- 平台侧的上传与清单写入在平台数据库事务中进行；平台数据库一次只运行一个事务，因此不再需要账号级锁。普通写入前检查、提交前复核。并发上传先预留增长差额，同一对象不能同时预留。上传/覆盖结算失败回滚原对象后释放预留；回滚失败保留预留等待校准。删除成功才释放清单容量。
- `lb_storage_files` 为清单，`lb_storage_reservations` 为有一小时期限的预留。`lb_publish_reservations` 预占账号发布名额；失败释放。过期预留在后续预留时清理。

Account storage combines each project's SQLite database size and durable content bytes across every project. Dependency trees, runtime caches, temporary exports and platform logs are excluded. Replacement uploads reserve their positive delta, restore old bytes on failure, and release capacity after successful deletion. Cleanup remains available above quota.

## 迁移与校准 / Migration and reconciliation

SchemaService 在应用启动时幂等新增权益、用量账本、清单及预留表和索引。不会删除历史数据。旧源码快照可继续读取；文本仍为 `{path,content}`，二进制为 `{path,content,encoding:"base64"}`。旧快照的真实字节即使尚未回填清单，也在容量查询中计入。

Worker 启动及每 5 分钟运行 StorageReconciler。逐项目读取内联附件、逐应用回填源码，分页列举上传和沙箱 bucket，再按账号提交校准；可重复运行。只有完整成功的对象列举才能清理对象清单；内联附件使用独立清单键，删除后即使未配置 bucket 也能释放用量。有活动预留的账号跳过，校准开始后新写入的清单保留。设置页展示总用量、分类和上限；预留可从 `lb_storage_reservations` 查询。

首次上线前先备份数据库，保持写入入口关闭，使用与 web 一致的配置启动 worker，等待首次 storage reconciliation 成功，再开放入口。配置中的 bucket/endpoint 必须能列出历史对象；列举失败应先修复凭据，不能手工将历史用量归零。web、worker、sandbox 必须一起更新，以保证每个持久化路径都支持预留回调。

Migrations are additive and idempotent. Start the updated worker and complete the initial inventory before reopening writes on an existing installation. Reconciliation runs at startup and every five minutes; it skips active reservations and preserves newer manifest mutations. Legacy text snapshots remain readable, and binary snapshots decode to their original bytes. Historical lockfiles absent from old snapshots cannot be reconstructed automatically.

## 应用数据 API 用量 / App data API allowance

迁到 Cloudflare 后，已发布应用的每次数据 API 调用都按量计费：一次 Worker 请求，加上平台库（解析 token）和项目库各一次 Durable Object 请求，再加上读、写的 SQLite 行数。这笔费用由应用的访客产生，不扣主人的额度，因此每个套餐设了每月上限（`PlanSpec.dataApi`），并以满额成本计入 `planStandingUsd`，由预算测试约束。单价见 `core/src/billing.ts` 的 `DATA_REQUEST_USD_PER_M`、`ROWS_READ_USD_PER_M`、`ROWS_WRITTEN_USD_PER_M`。

- 计入：`POST /api/data/:id/sql`，以及模板端点（inventory / product-3d / ledger）的读取和命令，即持有 workspace token 的应用、分享链接和外部 agent 发来的调用。
- 不计入：主人自己的页面、agent 搭建、`/schema`、模板安装。搭建费用已经由额度承担。
- 计量：项目库每次操作返回本次读写的行数（Durable Object 用 cursor 的 `rowsRead` / `rowsWritten`；本地文件只能统计返回行数和 `total_changes()`，读取行数偏低）。API 进程先在内存里累计，最多每 30 秒按账号、按自然月（UTC `YYYY-MM`）累加进 `lb_data_usage` 一次，不会每个请求都写平台库。
- 限额：只在托管环境（`DATA=cloudflare`）执行。账号对应的判定在进程内缓存 30 秒；任一项用满后，计量调用返回 402 `LIMIT:`，下个自然月恢复。主人和 agent 的调用不受影响。上限是软的：每个进程大约有一分钟的流量可能超出；isolate 退出时未保存的计数会丢失，误差偏向用户。
- 设置页「本月应用数据 API」显示三项的用量与上限。

Every data API call from a published app is billed per use on Cloudflare (Worker request, two Durable Object requests, SQLite rows), and visitors spend it, not the owner. Each plan has a monthly allowance whose full cost is part of its standing cost. Metered calls are the public `/sql` route and template endpoints; owner, agent and schema calls are not metered. Counts are batched in memory and added to `lb_data_usage` at most every 30 seconds; the hosted product refuses metered calls with 402 once any unit is used up, until the next UTC month. Local development counts but never refuses.

## 数据库直连已移除 / No direct database connections

项目数据不再存放在平台数据库中：每个项目有自己的 SQLite 数据库（`DATA=cloudflare` 时为每个项目一个 Durable Object，`DATA=local` 时为 `DATA_DIR/projects/` 下的文件）。因此原 Pro「数据库只读直连」及 `ro_<projectId>` 登录、`DATABASE_PUBLIC_*` 地址变量均已移除。需要在外部工具中使用数据时，使用数据 API 或下方的完整 SQL 导出。

Project data no longer lives in the platform database; each project has its own SQLite database. The read-only connection feature, per-project login roles and `DATABASE_PUBLIC_*` variables are gone. Use the data API or the SQL export below instead.

## 完整导出 / Complete exports

登录并通过项目归属和有效 Pro 检查后下载：

- `GET /api/projects/:projectId/export/sql`：项目 SQLite 数据库的 SQL 文本转储，包含结构与全部数据，不含平台账号。使用 `sqlite3 new.db < project.sql` 重建。
- `GET /api/projects/:projectId/export/source`：项目全部应用的源码 ZIP，路径为 `apps/<appId>/...`，包括配置、锁文件及静态/二进制资源。排除 `.env`（保留 `.env.example`）、密钥/凭据文件、依赖、构建与缓存目录。不要把生产秘密硬编码进源码。

响应 `Cache-Control: no-store`，流式传输并处理断开。源码采用 repeatable-read 游标逐文件读取，避免同时加载整个项目；现有 JSON 快照格式意味着单个文件仍需一次解码到内存。SQL 转储由项目数据库直接生成，不依赖 `pg_dump` 等外部客户端。

Downloads for members of the project's workspace provide a SQLite schema/data dump (`sqlite3 new.db < project.sql`) and a source ZIP for all project apps. SQL excludes platform accounts. Source includes lockfiles and binary resources, excludes known secret/dependency/cache paths, and reads one file at a time. No external dump client is required.

## 生成排队与计费 / Scheduling and billing

容器名额分配（平台数据库中的沙箱租约队列）使用 Pro/Free 优先级。同级按原始入队时间排序，不抢占执行中的任务。Free 等待 10 分钟提升至 Pro 同级，保留原始时间。等待中的任务每次申请容量（约每秒一次）都会按当前套餐重算优先级，因此升级后立即生效。取消、相同 requestId 重试及恢复沿用已有作业流程。

所有生产模型入口（聊天、命名、结构生成重试与 coding sandbox）经过用量观察器。每次 provider 请求生成独立 ID，记录 `lb_model_requests` 的输入、输出、缓存用量，按当前模型费率定价。平台账本以 `model:<requestId>` 或 `container:<runId>` 为幂等键，数据库唯一索引避免重复扣款。

`lb_generation_runs` 记录 coding run 和实测容器时长，模型与容器分开扣费，不再有固定 20 额度保底。BYOK 模型额度为 0，实际容器时间仍收费。零额度 BYOK 用量仍入账。provider 缺失用量或请求失败时标记 `usage_missing`，不估扣；已测但记账失败的请求保持 `measured`，每分钟幂等重试。超过 31 分钟未完成的运行标记 `interrupted`；进程崩溃而未持久化的容器时长不补猜。

后台核查：按 `lb_model_requests.status IN ('usage_missing','measured')`、`run_id` 查询异常，结合 provider request 日志调查；不要用预计 token 手工补扣。平台模型费率、缓存输入费率和 markup 仍由现有计费配置控制。

Pro has priority without preempting active work; Free ages into the same priority after ten minutes. Provider usage is persisted per request; retries incur only their own measured costs, while reconciliation cannot double-debit. Missing usage is flagged, not estimated. BYOK avoids model credits and retains measured container charges. Unmeasured crash time is never invented.

## 支付与本地验证 / Payment and validation

所有升级入口统一进入 `/pricing?billing=monthly`；在价格页选择 $9/月或 $96/年，再调用 Stripe Checkout。Pro 的 Business 意向也在价格页登记，Business 显示当前套餐。返回路径限制为站内主页、设置、价格和项目页（保留 app 参数）；价格页支付保留 `billing=monthly|yearly`，成功后等待服务端确认并刷新权益。支付配置与 Stripe CLI 步骤见 README。

价格页提供固定可见的「返回上一页」按钮，使用记录的站内来源地址；无来源时返回 `/home`。支付成功或取消先返回价格页，再由返回按钮回到来源页面。每个标签页使用 `sessionStorage` 最多保留 30 个外围页面的位置，URL 中的付款结果参数不拆分位置记录；月付/年付共用价格页位置。只记录窗口和 `data-page-scroll` 标记的设置、项目列表、后台容器，不记录聊天区、代码区或沙箱 iframe。存储只包含地址、坐标，不存聊天记录、源码或页面 HTML；存储不可用时在当前运行期间降级为内存。站内业务数据继续使用 Router 的默认 SWR 缓存，跨站整页返回重新加载数据后恢复坐标。

此次验证以本地与 Stripe Sandbox 为准。生产部署与正式收款密钥由独立上线流程执行。

```sh
bun run test
bun run typecheck
bun run lint
bun run build
```

数据库测试使用内存中的 SQLite（`localPool(':memory:')`），始终运行，不需要外部数据库。`S3_TEST_ENDPOINT`、`S3_TEST_BUCKET`、`S3_TEST_KEY`、`S3_TEST_SECRET` 启用对象存储测试，须使用可丢弃的 MinIO 测试 bucket，禁止指向生产或日常开发环境。

Database tests run against in-memory SQLite and always run. Object-storage tests need a disposable MinIO bucket; never point test URLs at production or everyday development storage. Validate Stripe with test keys/cards only. Deployment and live billing remain separate operations.
