# 全量迁移到 Cloudflare

目标：去掉 Railway、Postgres、Redis，lovbase 全部运行在 Cloudflare 上。当前没有付费用户，因此不做存量数据迁移、不做双写和灰度，旧项目可以作废。

## 为什么（以及不为什么）

- 运维：不再维护 Postgres / Redis / 两个 Railway 服务和部署排空。
- 就近：项目数据和沙箱容器都在 Cloudflare，`api → sandbox` 不再跨云（此前出现过 Oregon 的应用驱动 Mumbai 的容器）。
- 隔离：每个项目一个独立 SQLite（Durable Object），取代 schema + role 的逻辑隔离。
- 不指望：agent turn 的耗时主要是模型和容器构建，迁移不会让它明显变快。页面和数据 API 会变快。

## 目标架构

| 现在 | 迁移后 |
|---|---|
| Express + Nest + TanStack Start（Node，Railway Web） | 一个 Worker：Hono（`/api/*`）+ TanStack Start（Cloudflare 适配） |
| Postgres `p_<id>` schema + role + `SET LOCAL ROLE` | `ProjectDb` Durable Object，每个项目一个 SQLite |
| Postgres `public.lb_*` 和 Better Auth 表 | D1 |
| `FOR UPDATE` / advisory lock（计费、额度） | `Account` Durable Object，按账户串行 |
| BullMQ + Railway Worker | Cloudflare Queues；单个 turn 在 Durable Object / Workflow 里执行 |
| Redis 沙箱槽位租约 | 全局 `SandboxSlots` Durable Object |
| Redis Stream `lb:run:*:chunks` | 每个 run 一个 `RunStream` Durable Object（WebSocket，可休眠） |
| `LISTEN/NOTIFY` → SSE | 项目 / 用户级 Durable Object 广播 |
| `pg_dump` 导出 | 从 `ProjectDb` 导出 SQLite 文件 / CSV |
| Pro 直连数据库 | 下线 |
| R2、沙箱 Containers、Browser Rendering | 不变 |

## 产品约定变化（生成的应用）

生成的应用仍然只通过 `sql()` / `schema()` 访问数据，参数仍写 `$1, $2`（服务端改写为 SQLite 的 `?1, ?2`）。变化的是方言：

- SQL 是 SQLite：没有 `ILIKE`、`::` 类型转换、`now()`、`date_trunc`、`jsonb`；`RETURNING` 可用。
- `boolean` 列返回 `0 / 1`。
- `date` 列是 ISO 8601 文本（UTC）。
- `id` 仍是 uuid 文本，`created_at` 由数据库填。

需同步修改 `sandbox/template/AGENTS.md` 与 `api/src/modules/agent/skills/build-ui.md`。

## 阶段

### 阶段 1：项目数据迁到 `ProjectDb`（控制面仍在 Railway）

数据面先走，可独立上线验证：Railway 上的 API 通过 `INTERNAL_TOKEN` 调用 Worker 上的 `ProjectDb`。

1. **去掉 IR → 白名单 DDL 这条链路，让 AI 直接改自己的库。** 每个项目是物理独立的 SQLite，AI 的 SQL 碰不到别的项目，白名单 DDL 存在的主要理由（防止越权）消失了。
   - AI（以及 `sql()`）可以执行 `CREATE / ALTER / DROP`；`PRAGMA`、`ATTACH`、`sqlite_*`、`_cf_*` 仍然拒绝。
   - 表结构从 `sqlite_schema` + `PRAGMA table_info` 读出来，不再以 IR 为准。显示名、select 选项、link 目标这类 SQLite 表达不了的信息放在项目库内的 `_lovbase_meta` 表里，由 AI 一并维护。
   - 破坏性变更不再靠"先停下等确认"，改为每次结构变更前用 Durable Object SQLite 的时间点恢复（PITR，保留 30 天）记一个书签，界面上提供"撤销这次变更"。
   - `core/src/ir.ts`、`diff.ts`、`ddl.ts` 和 modeling 模块（propose / apply / generate）随之删除或大幅缩减；模板改成一份 SQL 种子脚本。
2. `ProjectDb` Durable Object（先放在 `sandbox` Worker，migration tag `v2`）：`apply(ddl)`、`query(sql, params, { readOnly })`、`tables()`、`export()`。
   - 用户 SQL：仍只允许单条 SELECT/WITH/INSERT/UPDATE/DELETE/VALUES；额外拒绝 `PRAGMA`、`ATTACH`、`sqlite_*`、`_cf_*`。
   - 只读：只读 token 只接受读语句。
3. API 侧改写这些文件的数据访问：`data/*`、`sql/*`、`projects.service`、`modeling/apply.service`、`templates/*`（含 inventory / product-3d 种子数据）、`integrations/sheet-imports.service`、`mcp-server/tools.service`、`agent/agent.service`、`limits.service`。
4. 删除 `roles/*`、`entitlements/direct-database.service`、`exports` 里的 `pg_dump`。
5. 改模板与 agent 指引中的 SQL 约定，用每个模板各生成一次应用做验收。

### 阶段 2：后端运行时迁到 Worker

1. 平台表迁到 D1（`schema.service.ts` 的 21 张表改写成 D1 migrations），Better Auth 改用 D1。
2. 计费 / 额度 / 积分的加锁逻辑放进 `Account` DO。
3. Nest 模块逐个改成 Hono 路由 + 普通服务对象；TanStack Start 改 Cloudflare 构建。
4. 事件推送改为 DO 广播。

### 阶段 3：队列与实时链路

1. BullMQ → Queues；turn 执行放进 DO（或 Workflows），模型流式输出写 `RunStream` DO。
2. 沙箱槽位 → `SandboxSlots` DO；同一个 Worker 内直接调用 `Sandbox` DO，去掉 `SANDBOX_URL` 的 HTTP 跳转。

### 阶段 4：切换

切 DNS 到 Worker，删 Railway 服务、Postgres、Redis，删除 `railway*.toml`、`Dockerfile`（根目录），更新 `DEPLOY.md` 和 CI。自托管（docker-compose）方案届时另议：Workers 运行时可用 `workerd` 自托管，但不在本次范围内。

## 风险

- Nest → Hono 本身是机械改写（19 个 controller、2 个 guard、33 个 module、62 个 `@Injectable`）：controller 改路由，guard 改中间件，module 删除，service 改成手动组装的普通类。可以先在 Railway 上用 Hono 的 Node 适配器完成并上线，再挪到 Workers。阶段 2 真正的工作量在数据访问从 `pg` 改到 D1 / DO。
- Workers 的 CPU 时间限制：turn 主要是 I/O，但上下文拼装、diff、打包这些 CPU 重活要实测。
- 单个 DO 串行执行：单项目的高并发写入受限；当前规模不构成问题。
- D1 不支持交互式事务：所有需要读后写一致的逻辑必须放进 DO。
