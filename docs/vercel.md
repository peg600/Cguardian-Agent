# 嘉德智能客服 · Vercel 与 Neon 部署

此配置使用演示场次、合成拍品及嘉德公开指南摘编。页面与接口同源。访客不需要模型账号。请勿输入真实姓名、联系方式或交易信息。预约可使用“测试访客”和 `guest@example.com`。服务端会拒绝识别到的其他邮箱和电话，不能保证检出所有个人信息。页面关闭会断开事件流，数据库中的会话、检查点和测试回执仍会保留。演示结束后可停用该部署，并按保留策略清理专用数据库。

## 1. 准备专用数据库

在 Neon 新建空数据库，选靠近 Vercel Functions 的区域。只需 Postgres，资料快照随仓库提供，文本、向量和会话保存在数据库中。初始化使用有权创建 schema 和 vector 扩展的角色。服务启动后首次业务请求会检查数据库标记、向量表及目录，检测到非演示场次将停止提供服务。请勿指向业务库。

在仓库根目录执行 `npx neon@latest init` 关联目标项目和分支，再执行 `npx neon@latest deploy` 同步 [Neon 配置](../neon.ts) 和本地变量。也可以从同一分支、同一数据库和同一计算端点复制两种连接串，保留平台生成的 TLS 参数。Node.js 端使用 pg 和 Drizzle，连接 Neon 时校验服务器证书和主机名。

| 服务端环境变量          | 用途                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`          | 带 `-pooler` 的池化连接，处理业务、检索、额度和事件读取                                                |
| `DATABASE_URL_UNPOOLED` | 直连地址，处理迁移、检查点和会话级 advisory lock。兼容旧变量 `CHECKPOINT_DATABASE_URL`，后者非空时优先 |
| `OPENAI_API_KEY`        | 具有 Responses 与 Embeddings 权限的项目密钥                                                            |
| `SESSION_SECRET`        | 独立随机值，至少 32 个字符，各函数实例共用                                                             |
| `WEB_ORIGIN`            | 可选。指定实际展示来源，例如 `https://your-project.vercel.app`，不带路径和末尾斜杠                     |

只在服务端配置密钥。可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 在自己的终端生成会话密钥。不要给变量加 `VITE_` 或其他公开前缀。

## 2. 初始化一次

使用 Node.js 24 和项目声明的 pnpm 版本。演示版使用 [.env.example](../.env.example) 作为模板。首次配置时，如果仓库根目录没有 `.env.local`，复制模板为 `.env.local`。已有文件时只补缺项，保留 Neon CLI 同步的连接串和分支信息。两条连接和 `SESSION_SECRET` 已填时，只需补 `OPENAI_API_KEY`。

本机按进程变量、`.env.local`、`.env` 的顺序取值，空字符串也会占用对应的键。模型、额度、并发和超时可保留模板默认值。Langfuse 默认关闭，`CHECKPOINT_DATABASE_URL` 留空即可使用 Neon 直连。独立服务和 Docker Compose 使用另一份模板，运行演示版无需执行 `pnpm init:local`。

本机 Node.js 需要使用已运行的 HTTP 代理时，可设置 `DEMO_HTTPS_PROXY`，仅支持回环地址。直连时留空。该选项只影响本地演示进程，服务器证书验证保持开启。不要将本机代理地址写入 Vercel。

```sh
pnpm install --frozen-lockfile
npm run build
pnpm demo:setup
```

尚未配置 OpenAI 时，可以先运行 `pnpm demo:setup --catalogue-only` 建表并导入目录。此时能验证拍卖会、专场和访客会话的读写，缺少向量的资料会计入 `pendingEmbeddings`，就绪检查返回 503。补充 `OPENAI_API_KEY` 后运行 `pnpm demo:setup`，确认 `pendingEmbeddings` 为 0。分别在两个终端执行 `pnpm demo:api` 和 `pnpm demo:web`，本机直接检查 `http://127.0.0.1:3001/health/ready`。

[初始化命令](../apps/api/src/cloud/init.ts) 只使用直连地址和 OpenAI 密钥。它执行业务迁移、创建 LangGraph 检查点表、安装 pgvector，核对[已审核来源](../knowledge/sources.example.json)与[资料快照](../knowledge/reference.json)，批量生成向量并在事务内更新演示目录和索引。首次导入 4 个拍卖会、17 个专场、31 个知识片段和 5 件拍品。首次会产生 Embedding 用量。重跑会滚动更新演示档期，复用内容和模型配置相同的向量。已有非演示 app schema 时会中止。

只更新指南时，在已初始化的演示库执行 `pnpm demo:setup --guides-only`。该命令先校验资料并准备缺失的向量，再在事务内替换 `guardian_demo.search` 中的指南分区，保留原有拍卖日期、专场、拍品和会话。请勿把自有资料混放到这个分区。23 份嘉德指南摘编来自 2026 年 12 月 6 日的资料快照，当前复核期限设为 2027 年 12 月 6 日。到期后检索和直接问答均停用对应资料，重新导入时也会跳过。

[知识快照](../knowledge/reference.json)中的 31 个片段用于检索和回答。23 份嘉德指南摘编共用 13 个帮助中心地址，4 份合成样例使用占位地址。当前快照不含经逐字核对的原文。补入原文时，在[来源清单](../knowledge/sources.example.json)对应版本的 `originalTexts` 中按片段 ID 登记，单段最多 2,000 字符。演示库的片段 ID 由文档 ID 和从 0 起算的序号组成，例如 `guardian-registration-0`。独立 RAGFlow 服务使用实际片段 ID。录入后需复核版本和有效期，演示库按上文更新指南。

数据库初始化独立于 Vercel 构建。首次升级到双模型版本需运行一次 `pnpm demo:setup` 创建用量表，已有向量按内容复用，费用记录保留。更换数据库需重新执行。日常重新部署无需重新入库。不要把初始化命令配置为每次请求的启动钩子。

演示首页的[嘉德艺术中心外景](https://www.cguardian.com/assets/background.webp)和[中国嘉德标识](https://www.cguardian.com/assets/logo.png)来自[中国嘉德官网](https://www.cguardian.com/)，随页面构建发布。替换素材时请核对来源、画面和元数据，更新 `scripts/audit-public.mjs` 中对应文件的 SHA-256 摘要。

## 3. 配置 Vercel

仓库将函数放在新加坡 `sin1`，与本项目的 Neon 计算端点同区。若更换数据库区域，请同步检查 [Vercel 函数区域](https://vercel.com/docs/functions/configuring-functions/region)。旧部署若仍指定 `gpt-4.1-mini`，删除这项覆盖或更新为下方型号。

1. 导入包含实际源码、`pnpm-lock.yaml` 和 [vercel.json](../vercel.json) 的 Git 分支。项目根目录选仓库根，Framework Preset 选 Other，Node.js 选 24.x。构建配置由仓库提供，执行 `pnpm demo:build` 并输出 `dist`。
2. 在 Production 中配置 `OPENAI_API_KEY`、`DATABASE_URL`、`DATABASE_URL_UNPOOLED`，另生成独立的 `SESSION_SECRET`。保留默认域名时省略 `WEB_ORIGIN`，代码从 Vercel 系统变量推导来源。自定义域名时显式设置 `WEB_ORIGIN`，并从这个域名访问。不要整份导入 `.env.local`，本机地址、监听端口和 Neon CLI 元数据无需上传。
3. 如需 Preview，单独设置环境变量、数据库和密钥。预览默认信任对应的 `VERCEL_URL`。更改环境变量后重新部署。避免给不受信任的分支注入可访问正式环境的密钥。
4. 访问 `/api/health/live` 和 `/api/health/ready`，后者应显示 `ready`。就绪探针只检查配置、库表及样例向量，不调用计费模型。首次唤醒数据库较慢时可重试。定向试用时建议在 Vercel 设置访问保护或写请求限流。开放访问会允许访客创建会话并消耗共享额度。
5. 打开首页点选一个示例并发送。先问“墨韵清赏专场在哪个厅？保证金是多少？”，检查展厅和 2300 元保证金，合成样例不应显示占位链接。询问“第一次参拍需要准备哪些材料？”时，应在答复下看到“首次参拍与现场登记”链接，无重复正文。再问“《溪山小景》画了几尾鱼？”和“委托他人代领拍品需要哪些材料？”。换到没有对应条款的专场时，不应沿用墨韵清赏的金额。

## 4. 运行边界和排障

- 复杂任务规划、跨任务综合及完整证据回答使用 `OPENAI_REASONING_MODEL`，默认 `gpt-6.3-astra`。意图识别、参数提取、工具选择、证据排序、条款编排和简单问答使用 `OPENAI_CHAT_MODEL`，默认 `gpt-6.2-sol`。只有这两个型号进入计费配置。明确的日程查询、按序号查单场详情及已审核的独立 FAQ 可省略最终模型调用。请求使用标准服务等级、低推理强度及 `store: false`，返回值通过 Zod 复核。提问与必要片段会发送给模型供应商。
- 演示入口给每轮在线请求 45 秒。复杂与轻量模型默认单次超时分别为 20 秒和 12 秒。最终生成和复核还受整轮剩余时间约束。输出额度包含推理 token，短结构化任务至少预留 1024 个输出 token。
- 普通只读咨询由 `research_plan` 按资料域组织查询目标，用 `research_select` 在观察结果后决定是否继续查证。每项最多两轮，最终保留至多 5 条候选。通用指南可补查适用的帮助中心索引，最多 40 段或 8,000 字；特定专场条款只在经核对的范围内检索。
- `research_answer` 按子问题和证据生成完整回答，`research_check` 复核结论。二者使用 `OPENAI_CHAT_MODEL`。发现缺漏或引用不符时在剩余时间内最多修订一次，无法核实时退回已查到的资料。日志 `research.delivery` 只记录状态、计数和生成复核阶段的耗时。`referenceFailures` 与 `reviewFailures` 分别累计程序核验、模型复核未通过的轮数，`calculations` 表示生成的候选算式数，实际采用情况需看答复。多轮核对增加延迟和费用，一次发问可能消耗多次模型额度。
- 向量模型固定为 `text-embedding-3-small`，维数 1024。知识检索先按资料类别召回，通过余弦相似度和中文相邻双字命中排序，过滤适用范围与有效期。每次返回至多 10 条片段。小规模演示图录按作者、编号或题名等条件取最多 20 件候选，日程每个目标最多取 40 条候选。超出样本规模需要另测召回率。
- 默认每个活跃函数实例最多 3 个独立领取任务的 Worker，可用 `WORKER_CONCURRENCY` 调至 1 至 6。请求入队后通过 `waitUntil` 在本次调用时限内消费，PostgreSQL 租约协调跨实例并发。会话 SSE 在连接期轮询已提交事件，空闲约 12 秒后释放。函数中断时，下一次有效入队或活跃会话读取可以再次唤醒调度。没有持续运行的后台进程，也没有无人访问时定时恢复的保证。
- `DEMO_DAILY_LIMIT` 默认 300，仅对发布环境（demo）按北京时间（`Asia/Shanghai`）每天 00:00 刷新。每次 GPT 调用、向量请求和重试分别计次，一次提问可能消耗多次额度。Vercel Preview、Production 和 `NODE_ENV=production` 强制使用 demo。同库部署共享次数。本机开发、建库（development）和评测（eval）不占用每日次数，用量仍计入分项和总费用预算。本地可设 `DEMO_BUDGET_SCOPE=demo` 复现发布限制。
- 403 先核对浏览器来源与 `WEB_ORIGIN`。持续 503 检查两个连接串是否匹配、迁移和向量是否已初始化。能查目录但不能回答时检查 OpenAI 权限、可用额度与当天请求数。排障只记录操作名、状态和耗时，不复制连接串或访客原文。
- 云端演示中的专场金额仅适用于该演示专场。通用参拍指南可展开查看来源，实际办理请核对最新公告。演示复用多 Agent 图、表单确认和版本检查。RAGFlow、Elasticsearch、本地推理服务和 OCR 发布流水线保留在独立开发路径。这里没有接通真实预约、支付或客户系统。

配置参考 [Neon 连接池](https://neon.com/docs/connect/connection-pooling)、[Vercel Functions](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package) 和 [OpenAI 向量接口](https://developers.openai.com/api/docs/guides/embeddings)。

## 5. 费用控制

Vercel 运行日志中的 `planner.context` 与可选的 Langfuse 同名记录展示每次构造规划上下文时的历史、记忆与合计 token 估算，以及保留、丢弃、截短和压缩情况。指标只含计数与标记，不记录原文、偏好值或对象标识。无需规划的查询不会产生此记录。同一个上下文可在规划重试时复用。

`pnpm demo:usage` 同时统计版本 2 快照中的偏好、目录引用及压缩覆盖情况，快照包括未调用模型的请求。模型输入的 P50 和 P95 使用已结算的调用记录，包含问题、指令及输出结构等开销。

执行 `pnpm demo:usage` 可按用途、模型和操作查看请求数、输入输出 token、推理 token、估算费用、待结算预留及平均时延。账本保存在 `guardian_demo.inference_usage`，不保存提问、提示词或模型回答。当前按 [OpenAI 标准短上下文单价](https://developers.openai.com/api/docs/pricing) 估算，区分缓存读取、写入和非缓存输入。推理 token 已含在输出中。价格变更时需更新 [计费表](../apps/api/src/cloud/budget.ts)。

同一数据库累计上限为 25 美元，`DEMO_BUDGET_USD` 可调低。本机开发与建库使用 development（5 美元），`pnpm demo:eval` 使用 eval（5 美元），Vercel 使用 demo（15 美元）。三个分项独立，不按日清零。换库、复制分支或从其他程序调用同一密钥时，账本不会跨库汇总。

每日次数用完时，聊天框会提示下次刷新时间。累计预算不足时，聊天框会提示联系管理员。两项同时受限时优先提示累计预算不足，因为等到零点也无法恢复。可用 `pnpm demo:usage` 查看北京时间当日的计数和累计费用。每日计数按日期分行保存，跨日后新请求使用新日期，取消尚未发出的请求时按原预留日期退回次数，无需定时清表。

请求前在短事务里检查分项与合计余额，发布环境同时检查每日次数。按请求字节数、额外开销、较高的缓存写入费率和输出上限预留。模型请求在事务外执行。收到完整用量后按返回值结算，断线或用量异常时继续占用预留。接近限额时可能提前拒绝请求。该保护仅覆盖本应用接入账本的调用，实际费用以供应商账单为准。

## 6. 本地核验

执行 `pnpm demo:build`，再在两个终端分别运行 `pnpm demo:api`、`pnpm demo:web`。打开 `http://127.0.0.1:5173`。这个模式会使用已配置的数据库和真实模型。

无密钥验证可执行 `pnpm demo:test`。如需验证真实数据库和完整页面链路，另准备仅在本机监听、已安装 pgvector 的空数据库 `auction_demo_qa`。把测试连接串放到当前终端的 `DEMO_TEST_DATABASE_URL`，主机须为 `127.0.0.1`。依次执行 `pnpm demo:build`、`pnpm demo:test`、`pnpm test:e2e`。测试会写入隔离库，用模拟 OpenAI 响应验证请求、任务调度和答案交付。没有配置该变量时会跳过数据库与云端入口的联调用例。
