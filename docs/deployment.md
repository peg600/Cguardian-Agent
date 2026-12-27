# 嘉德智能客服 Agent · 接入、部署与排障

在 Vercel 上部署完整演示页请使用[云端部署指南](vercel.md)。下面的命令用于官网组件接入、离线核验和独立服务环境。

## 官网接入

1. 执行 `pnpm build:shared`，在 Nuxt 项目中从工作区包 `@auction/chat-widget` 导入 [ChatPanel](../apps/web/src/components/ChatPanel/index.vue)。页面用 `v-if` 控制挂载，收到 `close` 时卸载面板。`title` 默认为“智能客服”。
2. [chatApi.ts](../apps/web/src/api/chatApi.ts) 在 setup 阶段读取 `useRuntimeConfig()`。每次请求和重连时调用 `~/utils/fetchUtils` 的 `getGFetchHeaders(config.public)`，再设置 JSON 或 SSE 请求头。
3. 面板通过 Teleport 挂到 `body` 下，宿主主题应使 `--color-primary` 在 `body` 可用。可选的 `--color-brand` 用于快捷图标和输入框焦点，省略时沿用主色。顶栏在桌面端高 54px，窄屏高 50px，另计顶部安全区。所有组件样式均限定在局部。宽屏宽度 400px，高度取视口的 80%，通常限制在 600 至 800px，矮于 600px 的窗口以可见高度为限。低于 64rem 时从右侧滑入，宽度不超过可用空间。
4. 官网反向代理同源 `/api` 到 Fastify，保留访客 Cookie、Origin 和事件游标。将 `WEB_ORIGIN` 配置为浏览器实际访问的官网源。对会话事件流关闭代理缓冲，避免合并多帧后才输出。组件在关闭时释放客户端连接，已提交的后台操作仍以服务端记录为准。

## 本机检查

在仓库根目录运行 `pnpm install --frozen-lockfile`。单独验证组件用 `pnpm test:e2e`。验证内存咨询图用 `pnpm test:demo`，也可以用 `pnpm sample:api` 启动只监听回环地址的样例 HTTP 服务。它默认使用 4173 端口，仅接受样例协议。文档图使用 `pnpm demo:ingestion`。

## 可选的模型联调

独立服务和 Docker Compose 使用 [.env.self-hosted.example](../.env.self-hosted.example)。执行 `pnpm init:local` 在本机生成含随机数据库口令、连接地址和会话密钥的 `.env`。命令不会覆盖已有 `.env`。这个文件不得提交或分享。

在 `.env` 中配置 `MODEL_PROVIDER=openai` 和 `OPENAI_API_KEY` 时使用 GPT。独立服务仍兼容 `MODEL_PROVIDER=deepseek` 和 `DEEPSEEK_API_KEY`。云端演示入口固定使用 OpenAI。模型模式会把问题、必要上下文或样例片段发给服务商并可能计费。只使用合成数据。

`sample:api:ai` 只替换模型端口，继续使用本地条款和内存草稿。`demo:ingestion:ai` 仍使用预解析页面和模拟 OCR。不要用这两条命令推断真实索引、OCR 或队列的质量。

## 开发环境

在空白的本机实例中运行下列命令。先配置 `.env`，确认 5433 和 3001 端口可用。数据库连接默认指向本机 5433 的 `auction_agent`，同一数据库中的 `app` 和 `workflow` 分别存业务表与检查点。

```sh
docker compose up -d --wait db
pnpm db:migrate
pnpm db:checkpoints
pnpm db:seed
pnpm dev
```

API 与 Worker 是独立进程。由宿主提供官网入口和反向代理。数据库写入只用于本地样例，依赖推理的功能需另行配置模型。不要把迁移或样例导入指向业务库。

## API 与 Worker 容器

已有本机进程占用 3001 时，先停止对应开发进程。Compose 默认只启动数据库。`app` 配置组构建 Node 镜像，完成迁移、检查点初始化与演示目录写入后分别启动 API 和 Worker。官网由宿主管理。

```sh
docker compose --profile app up -d --build
```

检查 [存活探针](http://127.0.0.1:3001/health/live) 和 [就绪探针](http://127.0.0.1:3001/health/ready)。就绪检查覆盖数据库连接、表结构、检查点、会话及模型配置，不会发起付费推理或查询真实索引。可使用 `docker compose --profile app ps -a` 检查初始化任务是否成功退出。

容器默认从数据库读取已发布的知识版本，宿主机默认读取本地清单。变更知识模式后需保证 API 和 Worker 同时使用相同配置。容器内访问宿主机上的 RAGFlow 需设置可达的 `COMPOSE_RAGFLOW_BASE_URL`。非 Docker Desktop 环境请按实际网络调整。`docker compose --profile app --profile search down` 停止本项目容器并保留命名卷。

## 扩展知识服务

RAGFlow、模型账号和 Langfuse 由使用者自行提供。Compose 不安装这些服务。`LANGFUSE_ENABLED` 默认关闭。服务模式使用 RAGFlow 前需要配置服务地址、访问密钥和允许的数据集列表。

- **文件模式**　参考 [清单示例](../knowledge/sources.example.json) 创建 `knowledge/sources.local.json`。样例 ID 只用于影子比对。按真实索引填写数据集、文档 ID、来源、适用范围和审批有效期，核实原文后再批准。`pnpm ingestion:shadow` 只读核对来源与参考快照。
- **本地发布**　管理命令默认要求隔离测试库。确实使用本机演练库时，显式设置 `AUCTION_RELEASE_LOCAL=1` 并确保 `DATABASE_URL` 指向 `127.0.0.1:5433/auction_agent`。不可同时提供 `AUCTION_E2E_DATABASE_URL`。文档写入适配器只接受回环地址 `http://127.0.0.1:8080`。`pnpm ingestion:release bootstrap` 会核对快照摘要、已批准来源与现有索引内容，不能用于空索引初始化。
- **文件入库**　按下方命令构建本机解析镜像。受控文件和批次清单放入 `.local/ingestion-inbox/`。[清单样例](../examples/ingestion/batch.json) 只描述结构，需另备相应的测试 PDF。执行 `pnpm ingestion:release enqueue batch.json` 后用 `pnpm ingestion:release worker` 处理，通过 `status <jobId>` 和 `show <versionId>` 查看任务和候选。按人工检查结果独立执行 `approve`、`publish` 或 `withdraw`。只在隔离环境中使用已获授权的资料。
- **拍品入库**　在完成迁移的空白本机库执行一次 `pnpm db:sample`，补入合成拍卖会和五个专场。它们使用导入记录标记，以覆盖真实导入时的父子校验，重复 ID 会使事务回滚。`pnpm db:seed` 不负责这些记录。执行 `docker compose --profile search up -d`，等待 ES、向量服务和重排服务就绪。该组首次启动需下载模型。保持默认 Compose 项目名 `auction-local`。本地发布开关开启后才可执行 `pnpm lots:release stage sample`。暂存不会自动批准和发布。
- **在线拍品检索**　仅给容器 Worker 配置单独的只读 ES 用户和密码，按需开启 `LOT_SEARCH_ENABLED`。服务名固定为 `es01` 和 `tei`。索引管理账号不可交给在线查询。重排默认关闭，如需启用，设置 `RERANK_MODE=cross_encoder` 并确认 TEI 重排端点可达。

```sh
docker build -t auction-docling:2.158.0 apps/ingestion/docling
docker build -t auction-docling-ocr:2.158.0 -f apps/ingestion/docling/Dockerfile.ocr apps/ingestion/docling
```

## 排障顺序

| 症状               | 先查什么                                                                         |
| ------------------ | -------------------------------------------------------------------------------- |
| 启动时端口被占用   | 样例接口可调整 `DEMO_PORT`。浏览器测试自动分配临时端口                           |
| 发送消息后一直排队 | 查看 Worker 是否运行、数据库是否与 API 一致、租约和检查点是否可用                |
| 模型有配置但无答案 | 分开检查模型名、结构化输出兼容性、调用额度和超时。确认模型模式没有沿用本地规则   |
| 检索为空           | 检查清单或发布记录、数据集白名单、适用范围与过期时间。不要关闭范围校验来增加命中 |
| 草稿冲突或会话失效 | 版本过期时重新核对摘要。本地会话丢失后新建对话，不自动重放写操作                 |
| 入库停止           | 核对复核原因、版式、来源及页码。先修正输入，再对指定条目重试                     |

这些配置用于开发和隔离验证。对外提供服务前，还需按部署环境完成 TLS、访问控制、数据保留、备份恢复、模型供应商及费用上限的专项验证。
