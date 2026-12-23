<img src=".github/assets/logo.svg" width="56" height="56" alt="Lovbase logo">

# Lovbase

[English](./README.md) · **简体中文**

给 1–10 人创业团队用的应用搭建工具,行业不限:客户、反馈、投资人、招聘。
说一句话或带上现有的表格,得到真实的数据库和可用的应用,改需求时已有数据一行不丢。

> MVP 验证中。Lovbase 是托管服务([lovbase.dev](https://lovbase.dev)),**目前不支持自部署。**
> 源码公开,可以阅读和贡献:AGPL-3.0,引擎部分 [`core/`](./core/README.md) 用 MIT。

## 这个项目真正在解的问题

让模型去改一个有数据的数据库结构,演示很容易,活下来很难。

用户说「把"名称"改成"公司全称"」。模型得在 `ALTER TABLE … RENAME COLUMN` 和「删掉这一列再加一列」
之间做选择。选错了,这一列的数据全没了,而用户得到的唯一提示是一个空白页面。

**把 prompt 写得更好只能让选错更少见,不能让它不可能。** 所以真正的问题不是怎么让模型永远不出错,
而是出错时损失有多小、能多快撤回。

## 答案

```
自然语言 → agent 直接写 SQL → 语句扫描 + 权限范围 → 书签 → 项目自己的 SQLite
```

**agent 直接写 SQL,包括 DDL,** 通过 `query` 工具执行。模型本来就擅长 SQL,中间再加一层翻译
只会多一个出错的地方。护栏放在语句周围:

- **每个项目一个独立的 SQLite 数据库**——`DATA=cloudflare` 时是每个项目一个 Durable Object,
  `DATA=local` 时是 `DATA_DIR/projects/` 下的一个文件。Lovbase 自己的平台表在另一个库里,项目 SQL 碰不到,
  任何东西出问题,影响范围就是一个项目。
- **一次请求一条语句,由扫描器把关**(`core/src/projectdb/sql.ts`):它认得字符串字面量、带引号的
  标识符和注释。`PRAGMA`、`ATTACH`、`BEGIN`、`VACUUM` 等一律拒绝。
- **权限范围决定调用方能做什么。** `app` 范围(生成的应用、数据 API、分享链接)只能读写行,不能改结构,
  也碰不到 `_lovbase_*` 表;`owner` 范围才能执行 DDL。读取在一个最终回滚的事务里执行,最多返回 1000 行。
- **每次结构变更前先打一个时间点书签。** 主人可以在对话里一键撤销;撤销会把整个数据库恢复到那一刻,
  之后写入的行也会一起回退。

Lovbase 展示给你的结构(`lb_projects.ir` / `ddl`)只是缓存,由 `core/src/projectdb/database.ts` 的
`describe()` 从 SQLite 读回;字段标签和下拉选项存在每个项目库里的 `_lovbase_meta` 表中。

## 产品面

| 路由 | 说明 |
|---|---|
| `/` | 公开官网,面向创业团队;`/for/startups` 和几个旧的团队页在 `/for/:id`(`core/src/teams.ts`) |
| `/home` | 提示框直接开建 + 给创业团队的起步应用 + 项目列表(每个套餐的项目数上限在 `core/src/plans.ts`) |
| `/p/:id` | Builder:Agents / Preview / Database / Code 四个 tab |
| `/s/:token` | 分享链接:无需登录,可查看和录入数据,不能改结构 |
| `/settings` | BYOK:自己的 OpenAI 兼容端点 + key(AES-GCM 加密存储) |

### 生成提醒与意见反馈

侧栏的「通知」显示应用生成完成和任务失败的未读消息，可点击打开对应应用或标为已读。浏览器通知需要在通知窗口或账号设置中主动开启，并保持一个已登录的 Lovbase 页面打开；后台轮询不属于关闭页面后仍可送达的 Web Push。普通对话与取消任务不产生完成提醒。

侧栏底部的「意见反馈」支持建议、问题报告和最多 3 张截图（PNG/JPEG/WebP，每张 2 MB）。反馈及截图保存在平台数据库，无需配置对象存储；截图仅提交者和管理员可读。管理员在 `/admin` 的「客户反馈」中按状态筛选，并标记为待处理、处理中或已处理。每个账号每小时最多提交 10 条。

## 数据 API(给自己写的前端、或沙箱里的编码 agent 用)

鉴权:`Authorization: Bearer <api_token>`(Database tab 里能看到),或主人的登录态。

```
GET  /api/data/:id/schema   → { workspace, dialect: 'sqlite', ir, ddl, readOnly }
POST /api/data/:id/sql      { sql, params }  → 行数据;单条语句,app 范围(只读写行,不能改结构)
POST /api/data/:id/schema   { sql }          → { applied, bookmark, ir, ddl };恰好一条 DDL
```

`/sql` 是 SQLite,占位符仍用 `$1` 写法。它以 `app` 范围执行:单条语句,不能执行 DDL,不能访问
`_lovbase_*` 表,读取在回滚事务里执行并最多返回 1000 行。`POST /schema` 只接受一条 DDL,立即生效,
没有确认这一步;让它可以承受的是返回的 `bookmark`:这次变更可以在项目对话里撤销。旧的 `/w/:id/*` 路径仍然可用。

## 本地开发

```bash
bun install
cp .env.example app/.env             # 填 LLM_* 或 ANTHROPIC_API_KEY
bun run dev                          # rspack 监听 api/ + vite dev,http://localhost:3008
```

这就是完整的应用:数据库是 `.data/` 下的 SQLite 文件(`platform.sqlite`,外加每个项目一个
`projects/<id>.sqlite`),任务在同一个进程里执行。不需要另起数据库或队列。

生成应用需要沙箱。本地最省事的是 Docker runner:

```bash
docker build -f sandbox/Dockerfile -t lovbase-sandbox:local sandbox   # 生成应用跑在里面的镜像,一次
bun run runner                       # 沙箱 runner :8788(每个生成的应用一个容器)
```

检查类命令:

```bash
bun run lint                         # oxlint(含分层规则)
bun run typecheck                    # api + app 的类型检查
bun run test                         # core 引擎 + 后端单测
```

附件需要对象存储。`docker compose up -d`(可选)在 :9000 起一个 MinIO 并建好附件桶——应用自己从不建桶,
生产环境那是面板上的一次性动作,凭证也不该有这个权限。然后放开 `app/.env` 里 `S3_*` 那一段。
如果 9000 端口被占,用 `MINIO_PORT=9200 docker compose up -d`,并把 `S3_ENDPOINT` 改成同一个端口。

`S3_*` 不配也能跑:附件会退回以 base64 内联,也就是把截图直接塞进数据库里的对话记录,
之后每一轮都重新发给模型。临时看看没问题,要存数据就别这样。

`bun run dev` 会先把 `api/` 打一次包,再并行跑 rspack watch 和 vite——后端是编译产物,前端从 `@lovbase/api`
引它。改后端代码时 rspack 重新打包,vite 会跟着重载。

启动时自动建平台自己的表。数据放在哪里只由一个变量 `DATA` 决定:`local`(非生产环境的默认值)
把 SQLite 文件放在 `DATA_DIR`(`.data`)下;`cloudflare` 用沙箱 Worker 里的 `PlatformDb` 和 `ProjectDb`
Durable Object。
环境变量在 `api/src/config/config.service.ts` 里集中声明并在启动时校验一次,填错的变量在启动就报错,
不会等到某条代码路径跑到才 500。

## Eval

[`api/evals/`](./api/evals/file-efficiency.md) 里只有一项评测:agent 改代码的工具在同样的修改上花了
多少次请求和多少 token,并与旧的整文件读写工具对比。它会真的调用模型;运行方式和最近一次的测量结果见
[`file-efficiency.md`](./api/evals/file-efficiency.md)。

## 沙箱:两种运行方式,同一份代码

生成应用的代码在沙箱容器里由 pi 编写和运行。主应用只认 `SANDBOX_URL`,后面可以是:

| | Cloudflare(`sandbox/src/index.ts`) | Docker runner(`sandbox/runner/`) |
|---|---|---|
| 运行 | Cloudflare Sandbox(Containers + DO) | 任意 Docker 主机,一个 app 一个容器 |
| 文件持久化 | R2 快照 + 平台数据库里的源码快照 | Docker 卷,容器重启不丢 |
| 预览地址 | `5173-<id>-<token>.<域名>` | 宿主机随机端口(生产前面放 Caddy 做通配子域) |
| 发布静态站 | R2 | 不支持(返回 501) |
| 打开预览检查报错 | Browser Rendering | 只能收到你已打开的预览上报的错误 |
| 隔离 | Cloudflare 托管 | 容器;多租户请给 Docker 装 gVisor(runsc) |
| 启动 | `cd sandbox && bun run dev` | `bun run runner` |

HTTP 接口只有一份,是 `sandbox/src/app.ts` 里的 Hono 路由;两边各实现 `sandbox/src/backend.ts` 的
`SandboxBackend`(exec / 读写文件 / 预览 / 销毁),差别全在那一层。主应用的客户端
(`api/src/modules/sandbox/sandbox.service.ts`)直接从路由类型推导,接口改了主应用编译就报错。

## 部署:Cloudflare 上的两个 Worker

托管版是两个 Cloudflare Worker,按这个顺序部署:

1. **`lovbase-sandbox`**(`sandbox/wrangler.jsonc`):跑生成应用的 Sandbox 容器;存放全部数据的
   Durable Object——`PlatformDb`(Lovbase 自己的表)和 `ProjectDb`(每个项目一个)——以及 `RunStream`
   (运行中的增量记录)和 `EventsHub`(变更通知);用户内容域名上的已发布应用。
2. **`lovbase`**(`app/wrangler.jsonc`):界面(TanStack Start SSR 和静态资源)和 API 在同一个 Worker 里,
   由 `vite build` 配合 `@cloudflare/vite-plugin` 构建。它按 `script_name: "lovbase-sandbox"` 绑定上面的
   Durable Object,既生产也消费投递任务的 Queue `lovbase-jobs`,用 Cron Trigger 跑周期维护,
   并开启 Smart Placement 贴近数据运行。

```bash
bun run --cwd sandbox deploy      # 先发:主应用要绑定它的 Durable Object
bun run --cwd app deploy          # 先构建 api/ 和 Worker(vite build),再 wrangler deploy
```

配置还是同一套环境变量,以 Worker secret 的形式设置(`wrangler secret put`);
`nodejs_compat_populate_process_env` 让它们出现在 `process.env` 里。附件存储是任意 S3 API(生产用 R2)。
前置条件、建队列、完整的 secret 清单、切 DNS 和回滚见 [DEPLOY.md](DEPLOY.md)。

**域名划分**:产品在 `lovbase.dev`,用户产物(预览、发布的应用)全在 `lovbase.app`。
把不可信的生成代码放在另一个注册域名下,它就拿不到产品域名的 origin。

预览地址是从沙箱 Worker 被访问的主机名推导的,所以它绑在 `lovbase.app` 根域上,
预览就是 `5173-<sandbox>-<token>.lovbase.app`,只有一层,免费的 Universal SSL 正好覆盖。
换成 `*.sandbox.lovbase.app` 会变成两层,需要额外买证书,没必要。沙箱用到 Containers,必须是 Workers 付费计划。

### 控制花费

Cloudflare 没有硬性的消费上限,超了就是按量计费,只能设用量告警,
所以沙箱的成本要靠结构去卡,这个项目里有三道:

- **额度系统**:对话按实际输入/输出 token 和模型档位计量,最低消耗 1 额度。生成任务按真实模型输入、输出、缓存用量与实际容器时间分别计费，
  已移除固定 20 额度保底。模型缺失用量时记录异常，只扣可核实费用。免费用户每月 30 额度。
- **`SANDBOX_SLOT_COUNT` + `max_instances`**:应用的租约队列在平台数据库事务里分配前者(默认 5),
  `sandbox/wrangler.jsonc` 中的后者是平台硬上限。槽位数必须小于等于硬上限。
- **保温期 + `SANDBOX_SLEEP_AFTER`**:任务结束后,从最后一次真实编辑起保温 120 秒,随后静态快照接管,
  到期的释放任务停止容器。平台的 5 分钟 idle timer 只作为最后兜底。详见 [QUEUE-SCHEDULING.md](QUEUE-SCHEDULING.md)。

容器规格也能降,`instance_type` 从 `standard-1` 往下还有 `basic`、`dev`、`lite`,
但 Boris 要跑 bun install 和 vite,降之前先在测试项目上验证。

**想要账单完全封顶**:别用 Cloudflare Containers,把沙箱换成自带的 Docker runner,
跑在一台固定价格的服务器上(`docker-compose.runner.yml`),主应用的 `SANDBOX_URL` 指过去即可。
代价是没有发布静态站的能力,预览要自己配通配子域。

### 收款(可选)

Pro 订阅通过 Stripe Checkout 收款，套餐外用量通过 Stripe 发票收取。配置与本地沙盒测试步骤见下方「用量与套餐」。

## 结构

四个包,按部署单元拆:`core` 是纯函数引擎,`api` 是后端,`app` 是界面,`sandbox` 是跑生成应用的服务。

```
core/src/             纯引擎代码,谁都能依赖
core/src/projectdb/   每个项目的 SQLite:语句扫描、权限范围、describe()、书签、模板业务逻辑
core/src/plans.ts     套餐、价格、额度成本(前后端共用的唯一定义)
core/src/templates.ts 带版本号的中英文模板目录（见 templates/README.md）
templates/inventory/ 原创库存应用，供只读预览和可编辑副本共用

api/                  后端(Hono 路由 + src/di.ts 组装的服务)。跑在 app Worker 里(src/worker-entry.ts),本地开发时跑在 dev server 里
  src/config/         所有环境变量在这里声明 + 启动时校验一次
  src/database/       平台数据库连接池(SQLite 文件或 PlatformDb)+ 建表
  src/modules/jobs/   任务队列(lb_jobs)和执行任务、周期维护的运行时
  src/common/         领域错误、Express⇄fetch 桥、全局鉴权守卫(@Public 才放行)
  src/modules/        auth · projects · apps · data · projectdb · credits
                      billing · llm · sandbox · agent · analytics · templates · ingest · limits
  rspack.config.ts    SWC 打包(DI 容器需要 decorator metadata,esbuild 给不了)

app/                  TanStack Start:界面 + SSR
  src/functions/      server functions,按域分文件,全部经 _ctx.ts 鉴权后调后端服务
  src/functions/_ctx.ts  唯一的鉴权入口,也是唯一知道 TanStack 请求机制的文件
  src/server.ts       Worker 入口(Cloudflare):API,然后 TanStack Start

sandbox/src/app.ts    沙箱 HTTP API(Hono,两种后端共用)
sandbox/src/backend.ts SandboxBackend 接口
sandbox/src/index.ts  Cloudflare 后端(Containers + R2),以及存放数据的 Durable Object
sandbox/runner/       Docker 后端(仅本地开发)
```

### 边界是被强制的,不是靠自觉

- **鉴权拿不到就编译不过**:业务服务只接受 `AccessService` 产出的 `UserCtx` / `ProjectCtx` / `AppCtx`,
  而它们只能由真实请求头换来。少写一行鉴权不会变成漏洞,会变成类型错误。
  控制器那侧是全局 `SessionGuard`,默认需要登录,`@Public()` 才放行。
- **依赖方向写在 `.oxlintrc.json` 里**:`app/` 不许 import `pg`、服务端 `better-auth` 或 `@lovbase/api` 的内部路径;
  `api/` 不许 import `@tanstack/*` 或 `react`(它要能脱离 app 单独跑);控制器不许直接查库。
  `bun run lint` 会拦。
- **API 的类型是构建产物**:`api` 用 tsc 输出 `dist/types`,`app` 只看这个,两边的编译选项不会互相干扰。


## 路由

```
/                     首页(未登录 = 官网落地页,已登录 = 模板 + 新建)
/pricing              价格
/projects             项目列表      /projects/:id   构建器
/share/:token         公开分享      /invite/:token  加入工作区
/settings             设置与用量     /admin          管理后台
/api/data/:ws/{sql,schema,events}   数据 API(旧路径 /w/:ws/* 仍可用)
/api/billing/webhook  Stripe 支付与订阅事件
```

## 用量与套餐

Agent 对话按实际输入/输出 token 和模型档位计量,最低消耗 1 额度。生成任务按真实模型输入、输出、缓存用量与实际容器时间分别收费，
已移除固定 20 额度保底。聊天、命名与结构生成重试逐请求记账，缺失用量记录异常，不估扣模型费用。BYOK 对话不收取用户模型 token 的额度,
但平台沙箱运行时间仍会收费。额度按套餐每期发放,管理员可在 /admin 单独赠送。套餐、价格、额度与上限只在
`core/src/plans.ts` 里定义一次。

1 额度等于 1 美分。Pro 支持 $9/月或 $96/年，两种方式均每月提供 600 额度，年付不会一次发放全年额度。
界面显示美元，额度只是账本单位。用完每月包含的 $6 后，Pro 用多少付多少，直到所有者设定的每月上限（新订阅默认 $20，0 为关闭）。到上限后停止搭建，已发布的应用和存储最多还能再用 $5。免费版不会产生账单。详见[套餐外用量](docs/free-pro-entitlements.md#usage-past-the-plan)。
Pro 不限项目数和在线应用数，超出包含量的存储和应用流量计入用量。额度包和 Business 不再出售，已手动开通 Business 的工作区保留。已购买的余额仍然有效，会先于账单使用。未配置支付时，Pro 购买入口显示暂未开放。

套餐属于工作区，不属于个人，也不按席位收费：成员数量不影响价格，用量由工作区统一支付。Free 为 10 个项目、200 MB 存储、1 个发布应用；Pro 不限项目数和发布应用数，包含 5 GB 存储。
邀请成员需要 Pro。每个人注册时都有一个个人工作区；另建的工作区需单独订阅 Pro 才能使用。
Pro 包含 BYOK、自选发布子域名、完整数据库导出(SQLite SQL)与源码导出,以及优先生成队列。
到期保留现有项目、数据、成员和已发布页面，按 Free 限制新增与写入，并停用 Pro 专属能力。
配置、回填、校准及验证方式见 [Free/Pro 运维说明](docs/free-pro-entitlements.md)。

本地 Stripe 沙盒配置（只创建测试商品）：

1. 安装官方 Stripe CLI 并运行 `stripe login`，选择对应的沙盒账户。
2. 在 `app/.env` 填写同一沙盒的 `STRIPE_SECRET_KEY=sk_test_...`，并设置 `BETTER_AUTH_URL=http://localhost:3008`。
3. 运行 `bun run stripe:setup`，脚本按 `core/src/plans.ts` 创建或复用五个价格及 Customer Portal 配置，写入 `app/.env`。
4. 另开终端运行 `bun run stripe:listen` 并保持运行。脚本将签名密钥保存至 `app/.env`，回调转发至本地 `/api/billing/webhook`。
5. 重启应用（开发：`bun run dev`；构建后：`bun run start:web`），进入 `/pricing` 或 `/settings` 测试付款。

```dotenv
STRIPE_MODE=test
STRIPE_ACCOUNT_ID=acct_...
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_PRO_MONTHLY=price_...
STRIPE_PRICE_PRO_YEARLY=price_...
STRIPE_PRICE_CREDITS_SMALL=price_...
STRIPE_PRICE_CREDITS_MEDIUM=price_...
STRIPE_PRICE_CREDITS_LARGE=price_...
STRIPE_PORTAL_CONFIGURATION=bpc_...
```

Hosted Checkout 不需要前端 publishable key。密钥仅保存在本地环境文件，不要提交到仓库。
正式环境必须显式设置 `STRIPE_MODE`；切换验收完成前保持 `disabled`。账户核验、迁移、发布暂停及人工退款步骤见 [Stripe 正式收款说明](docs/stripe-live.md)。
使用官方成功测试卡 `4242 4242 4242 4242`，任意未来到期日和三位 CVC；拒付测试卡为 `4000 0000 0000 0002`。
只在 Stripe 显示「沙盒」或「测试模式」时使用测试卡。

回调订阅 `checkout.session.completed`、`checkout.session.async_payment_succeeded`、
`checkout.session.async_payment_failed`、`checkout.session.expired`、`customer.subscription.created`、
`customer.subscription.updated`、`customer.subscription.deleted`、`invoice.paid`、`invoice.payment_failed`。
应用校验原始请求签名并在数据库事务内去重；返回页面会等待回调确认到账。
Customer Portal 支持付款方式、发票和到期取消，关闭套餐切换。取消后权益保留至已付费期限结束，续费失败不会延长权益。
重启监听器后若签名密钥改变，需再次重启应用。

自动化回归：`bun test api/tests/billing.test.ts core/tests/billing.test.ts app/tests/auth-return.test.ts`。
当前配置用于本地沙盒；正式收款需另行配置正式环境价格、密钥及可公开访问的 HTTPS 回调。
退款、争议处理和自动税费不在当前实现范围内。

## 聊天技能

在项目聊天中打开「＋ → 技能」，可启用内置技能或导入单个 `SKILL.md`。
自定义技能在同一项目的所有子应用间共享；启用状态按用户独立保存，持续对后续消息生效。
Agent 会在相关任务中按需加载指引。建模和 UI 两项核心指引始终启用，首页技能目录仅供浏览。

导入文件需为 UTF-8 Markdown，不超过 64 KiB，包含 YAML frontmatter 和非空正文：

```md
---
name: project-conventions
description: 统一项目界面规范。
---
沿用现有组件，日期使用 YYYY-MM-DD 展示。
```

名称由 1–64 个小写字母、数字和单个连字符组成，不能以连字符开头或结尾；描述为 1–1024 个字符。
不允许与内置技能或当前项目技能重名。导入后自动为导入者启用，删除会从整个项目移除。
不导入 ZIP、附属文件或脚本，也不会安装额外的 Agent 工具。

运行 `bun test api/tests/skills.test.ts`，验证格式校验、持久化、隔离和 Agent 上下文。

### 在自己的电脑上搭建

在对话框里打开模型菜单，选择 **连接本地电脑**，会得到一条命令，在装有 Node.js 22.12 或更高版本、并安装和登录了
[Claude Code](https://claude.com/claude-code) 的 Mac 或 Linux 电脑上运行。命令运行期间，选中这台电脑后发出的消息全部在本地处理，
AI 和沙箱都在这台电脑上：Claude Code 在一个文件夹里修改应用、安装依赖、做类型检查并构建。不使用云端容器，也不消耗 Lovbase 额度。
数据库、对话记录、构建后的预览和已发布的应用仍在 Lovbase。

- 连接器只有一个文件 [`app/public/connect.mjs`](./app/public/connect.mjs)，只向外发请求。第一次启动时会把
  [Anthropic 的沙箱](https://github.com/anthropic-experimental/sandbox-runtime)和 Bun 安装到 `~/.lovbase/tools`。
- 应用保存在 `~/.lovbase/projects/<app>/app`。每轮开始前会取回在 Lovbase 上的改动；同一个文件两边都改过时，以 Lovbase 上的为准。
  一轮结束或被停止时，源码和构建结果会传回 Lovbase。
- 命令在操作系统的沙箱里运行（Mac 用 Seatbelt，Linux 用 bubblewrap：`apt install bubblewrap socat ripgrep`），
  不能读写主目录里的其他内容，只能访问 `registry.npmjs.org` 和 `ui.shadcn.com`。连接器每次启动都会检查沙箱是否有效，无效就退出。
  Claude Code 启动时不带你的个人设置、hooks 和 MCP 服务器，它运行的命令也拿不到登录凭据。
- 每次构建后，服务器会用浏览器打开页面。构建失败或页面报错时，错误会交给 Claude Code 修复，最多两次。
- 单轮最长 12 分钟，源码和构建结果各不超过 24 MB。这类回合不能使用 `edit_app`。
- 服务端代码在 `api/src/modules/computers`。接入其他 agent 只需要把它的输出转换成 `turn-events.ts` 里的事件。

