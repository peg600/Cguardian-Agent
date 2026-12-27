# 嘉德智能客服 Agent

访客问「墨韵清赏专场在哪个厅？保证金是多少？」时，展厅要查目录，金额要查适用于该专场的条款。换到没有条款的专场，系统应当说清楚缺少什么依据。只有访客明确提出预约并确认摘要，才能生成回执。

项目使用 TypeScript 实现中国嘉德拍卖咨询、预约和知识处理流程，覆盖资料解析、质检、审核与发布。

仓库中的场次安排、拍品信息、条款和对话均为测试样本。实际拍卖安排与规则以中国嘉德公告为准，测试回执不会产生真实预约。

## 在线演示版

[部署指南](docs/vercel.md)说明如何在 Vercel 与 Neon 上运行客服。服务端用 GPT-6.3 Astra 做复杂规划与综合，用 GPT-6.2 Sol 处理参数提取、重排和简单问答。OpenAI Embedding 和 pgvector 负责检索。每个函数实例默认按需唤起最多三个 Worker，所有实例共用数据库中的费用账本。

按[演示版配置模板](.env.example)在仓库根目录的 `.env.local` 中补齐第一组变量，保留 Neon CLI 写入的连接串。准备好独立数据库和服务端环境变量后执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm demo:setup
pnpm demo:build
```

本机联调用两个终端分别运行 `pnpm demo:api` 与 `pnpm demo:web`。初始化向量和真实模型调用会产生 API 用量。只有数据库连接时可先用 `pnpm demo:setup --catalogue-only` 导入资料，配置 OpenAI 后再执行 `pnpm demo:setup` 补齐向量。无需密钥的核验方式见下文。

## 客服对话面板

[ChatPanel](apps/web/src/components/ChatPanel/index.vue) 由官网按需挂载。首次发送时创建会话，关闭时通知父组件卸载。再次打开时从空白对话开始。

```vue
<ChatPanel v-if="chatVisible" @close="chatVisible = false" />
```

组件与服务端共享[运行时契约](packages/contracts/src/index.ts)。请求头和主题色由官网提供，详见[接入说明](docs/deployment.md#官网接入)。

## 本地核验

使用 Node.js 24.18 或更高的 24.x 版本和 pnpm 10.34.9，在项目根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm test:demo
pnpm test:e2e
```

第一组测试通过回环 HTTP 接口和内存检查点执行咨询图，覆盖条款引用、跨场查询、预约确认与重试。第二组在浏览器内挂载组件，使用独立的模拟接口检查布局、消息流和异常恢复。两组均使用合成数据，无需模型密钥。

联调官网时运行 [API 和 Worker](docs/deployment.md#开发环境)，由官网代理同源 `/api`。要单独观察内存图，可用 `pnpm sample:api` 启动本机样例接口，查看 [接口信息](http://127.0.0.1:4173/api/demo/info)。样例接口只提供 `/api/demo` 下的 JSON 请求，无法承接组件的会话流。

## 跑一遍入库和评估

```sh
pnpm demo:ingestion
pnpm knowledge:sample
pnpm lots:sample
pnpm eval --validate
pnpm check
```

第一条命令执行文档处理图，逐项输出工具、结果与停止原因。第二、三条命令核对知识快照并演示拍品重复入库。`--validate` 只校验评测集。浏览器测试需要 Chromium 或兼容的本机浏览器。耗时和外部服务要求见[验证说明](docs/evaluation.md)。

## 阅读顺序

1. [产品与试点](docs/product.md) 解释哪些服务问题值得自动化，以及怎样用人工基线判断效果。
2. [系统架构](docs/architecture.md) 沿一条复合问题跟踪在线图，再看文档如何成为可引用资料。
3. [代码导读](docs/code-guide.md) 按问题定位具体文件、函数与测试。
4. [技术决策](docs/decisions.md) 记录方案取舍、适用条件和代价。
5. [部署与排障](docs/deployment.md) 说明本地配置、服务依赖、故障定位与数据边界。
6. [两轮问答优化复盘](docs/answer-optimization.md) 对照三个版本的答复质量、降级、耗时和模型费用。

`pnpm audit:public` 检查待分享的源码和样本。它跳过本机设置、依赖、构建产物及 Git 历史，不能代替对新增文件的人工复核。
