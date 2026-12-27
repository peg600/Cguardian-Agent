# 嘉德智能客服 Agent · 代码导读

仓库使用 pnpm workspace。`apps` 包含 API、资料处理服务和官网客服组件，`packages` 放跨应用契约及执行机制。`examples` 和 `knowledge` 分别提供合成拍品及参拍指南、演示规则，`evals/cases` 放可执行的评测定义。

## 从一个问题进入代码

以「玉色流光专场保证金是多少？查不到就帮我预约咨询」为例，建议在下列位置设置断点。

| 想看什么                 | 入口                                                                                                                                                                    | 观察点                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 官网如何挂载客服         | [ChatPanel](../apps/web/src/components/ChatPanel/index.vue)                                                                                                             | 响应式布局、关闭事件与卸载清理                                  |
| 会话如何收发             | [chatApi.ts](../apps/web/src/api/chatApi.ts) · [useChat.ts](../apps/web/src/composables/useChat.ts) · [useWorkflow.ts](../apps/web/src/composables/useWorkflow.ts)      | 公共头、幂等键、流式事件与断线重连                              |
| 如何区分查询与确认       | [ConsultationForm.vue](../apps/web/src/components/ChatPanel/ConsultationForm.vue) · [useConsultationForm.ts](../apps/web/src/composables/useConsultationForm.ts)        | 补充资料、确认和取消如何核对版本                                |
| 本地请求如何接入实际图   | [conversation.ts](../apps/api/src/demo/conversation.ts) · [adapter.ts](../apps/api/src/demo/adapter.ts)                                                                 | 识别模拟边界，查看输入、版本、检查点和只读模式                  |
| 为什么没有越权预约       | [planner.ts](../apps/api/src/agent/planner.ts) · [form-planner.ts](../apps/api/src/agent/form-planner.ts)                                                               | `consultationIntent`、条件依赖、否定表达及计划合法性            |
| 先锁定哪一场             | [auction-graph.ts](../apps/api/src/agent/auction-graph.ts) · [lot-graph.ts](../apps/api/src/agent/lot-graph.ts)                                                         | `executeAuction` 和 `executeLot` 如何处理唯一命中、无命中与歧义 |
| 为什么不能用另一场的金额 | [policy-graph.ts](../apps/api/src/agent/policy-graph.ts) · [knowledge.ts](../apps/api/src/tools/knowledge.ts)                                                           | `executePolicy` 的范围绑定、证据筛选和引用约束                  |
| 如何打断和继续           | [form-engine.ts](../apps/api/src/agent/form-engine.ts) · [memory.ts](../apps/api/src/demo/memory.ts)                                                                    | `executeAgentGraph` 暂停后如何通过新动作恢复                    |
| 服务模式如何处理并发     | [HTTP 路由](../apps/api/src/routes/conversations.ts) · [任务仓储](../apps/api/src/repositories/workflow-task-repository.ts) · [Worker](../apps/api/src/agent/worker.ts) | 访客归属、依赖就绪、任务领取和完成提交                          |
| 如何复现异常             | [API 回归](../apps/api/src/demo/server.test.ts) · [浏览器回归](../tests/e2e/widget.spec.ts)                                                                             | 插问、跨场、已取消草稿、幂等确认与响应丢失                      |

## 从一页文档进入代码

1. [document-sample.ts](../apps/ingestion/src/document-sample.ts) 构造四种合成页面并注入模型和 OCR 端口。真实文件入口在 [file-worker.ts](../apps/ingestion/src/file-worker.ts)。
2. [document-agent.ts](../apps/ingestion/src/document-agent.ts) 中的 `prepareDocument` 先检查资料，再决定是否修复和怎样分段。`choose` 把允许的动作交给 [共享 Runtime](../packages/agent-runtime/src/index.ts)，实际工具返回后还要复核。
3. [scope-evidence.ts](../apps/ingestion/src/scope-evidence.ts) 和 [feedback.ts](../apps/ingestion/src/feedback.ts) 分别提供范围证据、候选检索反馈。对照 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 查看错误范围和预算耗尽的处理。
4. [document-index.ts](../apps/ingestion/src/document-index.ts) 管理文档索引，[lots.ts](../apps/ingestion/src/lots.ts) 处理拍品。两条路径在 [releases.ts](../apps/ingestion/src/releases.ts) 汇合，发布前后分别验证内容和当前状态。

## 修改时保持分层

- 改接口先看 [contracts](../packages/contracts/src/index.ts)。前后端共用运行时校验，TypeScript 类型不能替代对模型或网络输入的验证。
- 改业务流程优先给对应图补一条成功和一条停止用例。涉及写入时增加重复请求及过期版本用例。
- 改知识样本同时更新来源清单和评测。只有人工核对快照后才调整共享摘要，避免新内容自动继承旧审批。
