# 排队调度与容器保温

本文描述当前实现:任务如何排队、由谁执行、如何分配沙箱容器、任务结束后容器如何保温与释放。
代码入口:

- `api/src/modules/jobs/job-queue.service.ts`:投递、补投、心跳、延迟任务;
- `api/src/modules/jobs/worker-runtime.service.ts`:执行任务和周期维护;
- `api/src/modules/jobs/job.repository.ts`:`lb_jobs` 的读写和状态转换;
- `api/src/modules/sandbox/sandbox-lease.service.ts`:容器槽位、租约和等待队列。

没有 Redis,也没有 BullMQ,也没有单独的 Worker 进程。所有调度状态都在平台数据库(一个 SQLite:
本地是 `DATA_DIR/platform.sqlite`,Cloudflare 上是 `PlatformDb` Durable Object)里。平台数据库一次只
运行一个事务,所以"读、判断、写"放进一个事务就是原子的,不需要行锁或 Lua 脚本。

## 1. 两种运行形式,同一份代码

| | 本地开发(`DATA=local`) | Cloudflare(`lovbase` Worker) |
|---|---|---|
| 投递 | `JobQueueService` 直接调用本进程的 `WorkerRuntimeService` | 启动一个 Workflow 实例(绑定 `JOB_RUNS`),实例 ID 就是任务 ID |
| 执行 | 本进程内,最多 `TURN_WORKER_CONCURRENCY`(默认 20)个并发 | 每个任务一个实例(`app/src/worker.ts` 的 `JobRun`),立即启动,互不等待 |
| 周期维护 | 进程内定时器 | Cron Trigger:`* * * * *`,调用 `tick(scheduledTime)`;存储盘点每 5 分钟一次 |
| 延迟任务唤醒 | 进程内 `setTimeout` | 带 `delaySeconds` 的 Queue 消息 `{ task: 'due' }` |
| 运行录制 / 浏览器事件 | 内存 | `RunStream` / `EventsHub` Durable Object |

`WorkerRuntimeService.onModuleInit` 看到 `JOBS` 绑定就不启动任何定时器,一切由
Workflow 实例(→ `runJob`)、Worker 的 `queue()`(→ `handle`)和 `scheduled()`(→ `tick`)驱动;没有绑定时它注册为
本进程的投递目标并启动定时器。

任务不在 Queue consumer 里执行:Queues 只在处理完一批消息之后才考虑增加 consumer,处理期间不会。一轮对话要跑
几分钟,后来的任务就可能一直等着它。Queue 现在只送"有延迟任务到期"这种短消息。

## 2. `lb_jobs` 是队列

一行 `lb_jobs` 就是一个任务(Agent 对话轮次,或构建 / 发布 / 预览这类应用操作)。投递只是"去领取任务 X"
的提醒,真正的事实在这一行里:

- `input`:执行所需的不可变输入快照(消息、模型档位、操作类型等)。执行时不读"当前最后一条消息"来猜输入,
  否则排队期间的编辑会改变任务含义。
- `request_id` 唯一:同一请求重复提交只会得到同一个任务;同一 `request_id` 带不同参数会被拒绝。
- `priority`:见第 5 节。
- 部分唯一索引 `lb_jobs_active_project`:同一项目最多一个处于
  `queued / waiting_capacity / starting / running / finalizing` 的任务,由数据库保证。
- 同一用户最多 3 个 `queued / waiting_capacity` 的任务。

状态机:

```text
queued -> waiting_capacity -> starting -> running -> finalizing -> succeeded

queued / waiting_capacity                    -> cancelled(直接结束)
starting / running / finalizing              -> cancelling -> cancelled
任意执行状态                                  -> failed / interrupted
```

## 3. 提交与投递

`createTurn` 在一个事务里保存对话、写 `lb_runs`(稳定的 `runId`)并插入 `lb_jobs`,提交后才调用
`JobQueueService.enqueue(jobId)`:启动 Workflow 实例(Cloudflare)或直接交给本进程的运行时(本地),然后写
`enqueued_at`。同一个任务 ID 只能有一个实例,重复启动会被拒绝并视为已投递。

投递失败时任务仍以 `queued` 留在数据库里。`reconcile()`(本地每 5 秒,Cloudflare 每分钟)重新投递
`status = 'queued' AND enqueued_at IS NULL` 的任务,并结算执行者已经死掉的任务(见第 4 节)。

## 4. 执行

`execute(jobId)`:

1. **领取**:一条条件 `UPDATE`,只有 `queued / waiting_capacity` 且未请求取消的任务能变成 `starting`,
   并写入 `worker_id`。领取失败说明是重复投递(Workflow 重新执行这一步)或执行者已失联,此时
   `interruptRedelivery` 把仍处于执行状态、但属于别的执行者的任务标记为 `interrupted`——
   **永远不重放已开始任务的副作用**。
2. **心跳**:每 10 秒写一次 `lb_job_heartbeats`。心跳超过 90 秒没更新的任务由 `reconcile` 结算为
   `interrupted`(若已请求取消则为 `cancelled`),用户可以重试。进程关闭时不等待运行中的任务,
   它们的心跳停下,由下一次 reconcile 结算。
3. **等待容量**:状态改为 `waiting_capacity`,每秒尝试一次 `SandboxLeaseService.acquire`,直到拿到槽位
   (第 5 节);期间检查取消标记。
4. **运行**:`markRunning` 后开始模型循环(或应用操作)。租约每 `SANDBOX_LEASE_RENEW_SECONDS` 续一次,
   续租失败就中断本轮;每 2 秒检查一次 `cancel_requested_at`。
5. **结束**:成功、取消、失败或中断都写回 `lb_jobs`;积分耗尽时先保存源码和对话,再尽量生成静态快照,
   结果记在任务的 `recovery` 里。

取消:`requestCancel` 对排队中的任务直接写 `cancelled`;执行中的任务写 `cancel_requested_at` 并转为
`cancelling`,执行者在下一次轮询时中断。已经开始执行的应用操作不能取消。

Cloudflare 上一个 Workflow 实例只有一个步骤,执行 `runJob`。任务失败由 `runJob` 自己处理(已在数据库里结算),
不会重试;只有任务还没被领取就出错(例如数据库连不上)时才抛出,由 Workflow 按指数退避重试,前后约半小时。
如果执行中途消失、步骤被重新执行,会在第 1 步被识别出来。这一步的时限是 30 分钟。

## 5. 容器槽位与租约

Worker 并发不等于容器容量:任务结束后容器还会保温,任务已结束但槽位仍被占用。容量由
`SandboxLeaseService` 单独控制,共有 `SANDBOX_SLOT_COUNT`(默认 5)个槽位,必须小于等于
`sandbox/wrangler.jsonc` 的 `max_instances`(Cloudflare 的硬上限)。超过应用自己的上限,用户看到
"等待构建资源";超过 Cloudflare 的上限,用户只会看到卡住。

表(时间均为毫秒时间戳):

```text
lb_sandbox_leases    app_id → slot_id, owner_job_id, generation, state(busy | warm | releasing),
                     lease_until, warm_until, composer_at
lb_sandbox_waiting   等待槽位的任务:job_id → score
lb_sandbox_counters  generation 计数器
lb_sandbox_marks     带过期时间的标记(composer 活动、keepalive 限频)
```

每个操作都是一个平台数据库事务。规则:

1. 同一 app 已有 `warm` 租约(或本任务自己的 `busy` 租约)时直接接管,变为 `busy`,不回到队尾。
2. 同一 app 有别的任务的活动租约时等待:一个 app、一个容器、一份租约。
3. 否则进入 `lb_sandbox_waiting`,只有排在第一位且有空闲槽位时才分配。
   `score = created_at`(优先级 1)或 `created_at + 1e15`(优先级 2)。优先级由
   `core/src/entitlements.ts` 的 `generationPriority` 计算:付费套餐为 1;Free 为 2,等待满 10 分钟后
   提升为 1,保留原始时间。每次尝试 `acquire` 都会重算,所以升级套餐后下一秒就生效
   (`JobQueueService.refreshPriorities` 因此是空操作)。
4. 每次分配新槽位,`generation` 递增(且不小于当前时间)。启动、写文件、停止等沙箱控制请求都带
   generation,沙箱拒绝旧 generation 的操作,防止失联的执行者复活后继续写入。
5. 租约 TTL 为 `SANDBOX_LEASE_TTL_SECONDS`(默认 45)秒。过期租约由维护任务 `container.reap`
   回收:先认领(`releasing`),停止旧容器,成功后才释放槽位。

## 6. 任务结束后的保温与释放

```text
busy ──任务结束、源码已保存──> warm(CONTAINER_WARM_GRACE_SECONDS,默认 120 秒)
  │                              │
  │  新任务提交:复用容器 <───────┤
  │  composer 真实编辑:warmUntil 后移
  │                              │
  │                              └─ 到期 -> releasing -> 确认静态快照 -> 停止容器 -> 释放槽位
  │
  └─ 任务失败 / 租约丢失:直接 releasing -> 停止容器 -> 释放槽位
```

任务结束时 `markWarm`,并在 `lb_scheduled` 里写一条 `container.release` 延迟任务
(键 `release-{appId}-{generation}`,`run_at = warmUntil`)。延迟任务在数据库里,不依赖某个进程的定时器;
`wake()` 只是让它准时被看到(本地 `setTimeout`,Cloudflare 上带延迟的 Queue 消息),周期维护
(`scheduled`)是兜底。`takeDue` 在一个事务里取出并删除到期任务,所以每个任务只执行一次。

释放(`releaseWarm`)时重新校验:租约必须仍是 `warm`、generation 一致且已到期,否则什么都不做——旧的释放任务
不能停掉一个已被新任务接管的容器。随后在快照版本落后于源码版本时调用 `finishBuild` 最多重试 3 次,
把 app 的运行时预览状态标为 `snapshot`、`cold` 或 `snapshot_failed`,再停止容器、释放槽位。
释放过程出错时,延迟任务按 2 秒、4 秒指数退避重试,共 3 次。

"仍在编辑"只算对话框内容的实际变化。前端防抖 3 秒后调用 `composerActivity`:

- 记录 `composer:{appId}` 标记;
- app 处于 `warm` 时把 `warmUntil` 推迟到现在 + 保温时长,并重新安排释放任务;
- 对仍存在的 warm 容器做 keepalive,每个 app 最多每 30 秒一次,并校验 generation;
- 不会从 cold 状态启动容器。冷容器只在下一次真正提交任务时启动。

`SANDBOX_SLEEP_AFTER`(沙箱平台自身的空闲休眠,`sandbox/wrangler.jsonc` 中为 5 分钟)必须大于保温时间,
它只是兜底。

## 7. 运行录制与事件

Agent 每一轮流出的 UI 消息都会被录制,浏览器刷新或断线后可以从头重放并继续跟随
(`api/src/modules/projects/run-chunk.store.ts`,规则在 `core/src/runtime/runlog.ts`)。Cloudflare 上每个
run 是一个 `RunStream` Durable Object,本地录制在内存里。录制在运行中续期,结束后保留
`RUN_CHUNKS_TTL_SECONDS`(默认 2 小时),单个 run 上限 `RUN_CHUNKS_MAX_BYTES`(默认 32 MiB,超过后该录制停止,
对话和执行继续)。录制不是对话历史的事实来源:缺失时页面回退到已保存的对话。

排队状态从 `lb_jobs` 读取,不混入录制:页面显示排队中、等待构建资源、正在启动、执行中。任务状态变化
通过 `EventsHub`(本地为内存)向打开的页面发"有变化,请重新读取"的提示,数据库仍是最终状态来源。

## 8. 配置

```text
TURN_WORKER_CONCURRENCY=20         仅本地开发:进程内同时执行的任务数
SANDBOX_SLOT_COUNT=5               容器槽位,<= max_instances
SANDBOX_LEASE_TTL_SECONDS=45
SANDBOX_LEASE_RENEW_SECONDS=10
CONTAINER_WARM_GRACE_SECONDS=120
RUN_CHUNKS_TTL_SECONDS=7200
RUN_CHUNKS_MAX_BYTES=33554432
```

Cloudflare 上的 Workflow(`lovbase-jobs`)、Queue(同名,只送到期提醒)和 Cron Trigger 在 `app/wrangler.jsonc` 中配置;部署步骤见 [DEPLOY.md](DEPLOY.md)。

## 9. 测试

- `api/tests/job-recovery.test.ts`:心跳超时结算、重复投递不重放、每个任务只启动一次;
- `api/tests/sandbox-lease.test.ts`:槽位分配、优先级与年龄排序、warm 复用、generation、过期回收;
- `api/tests/run-stream.test.ts`:录制、重放与过期。

均使用内存中的 SQLite(`localPool(':memory:')`),不需要外部服务。
