# 嘉德智能客服 Agent · 技术决策记录

按问题的依赖关系整理。每一项说明何时值得增加复杂度、承担什么代价，以及如何检查。样本日期只用于测试业务有效期。

## 01 · 固定事实与自然语言分工

时间、地点、场次归属和拍品编号以结构化目录为准。读者可以直接按字段查询，经过审核的常见问题也能走短路径。模型负责拆解复合意图、选择受限动作和组织有出处的答案。

让所有请求先经过模型会增加等待和费用，尤其在用户已给出明确编号时。维护短路径的代价是要持续检验命中边界。若确定性匹配会吞掉后半句的咨询意愿，就要退回复合规划。

代码见 [engine.ts](../apps/api/src/agent/engine.ts) 与 [reviewed-faq.ts](../apps/api/src/tools/reviewed-faq.ts)。

## 02 · 从单一对话循环拆出领域图

单一循环适合调用一次目录工具。问题变成「查场次、核实保证金、查不到就预约」后，第三步必须依赖第二步的证据状态，第二步又必须知道具体场次。把这些条件仅写进一个长提示词，难以独立验证每个动作的前提。

Supervisor 给出带依赖的任务，宿主检查合法性。拍卖、规则和咨询各自管理工具、输出和停止条件。代价是更多中间状态、版本和超时处理。独立问题优先走短路径，只有确实存在依赖时才传递结果。

代码见 [planner.ts](../apps/api/src/agent/planner.ts)、[read-task.ts](../apps/api/src/agent/read-task.ts) 和 [form-engine.ts](../apps/api/src/agent/form-engine.ts)。

## 03 · 把执行约束放进共享 Runtime

在线咨询和离线文档处理都需要控制工具权限、输入输出、超时和重复动作。每个图自行实现容易出现同一动作在不同入口权限不同的情况。

Runtime 按角色和执行归属检查工具调用。LangGraph 表达业务状态的转移，Runtime 负责一次受限决策怎样运行。数据库租约、草稿版本和最终写入仍由业务层负责。引入统一接口后，新增工具需要同时声明契约、角色及预算，并测试被拒绝的输入。

代码见 [Runtime](../packages/agent-runtime/src/index.ts)、[在线适配层](../apps/api/src/agent/online-runtime.ts) 和 [入库动作记录](../apps/ingestion/src/action-journal.ts)。

## 04 · 分开检索条款和拍品

拍品检索需要精确编号、作者、年份、语义相似和排除条件。规则检索更关心原文、版本、适用专场、渠道和角色。把两者混入同一个向量集合容易让相似名称掩盖错误的专场。

目录事实由 PostgreSQL 管理。拍品可结合 Elasticsearch 字段过滤和向量候选，规则资料经 RAGFlow 返回片段后再检查资格并可选重排。即便另一场有很相似的答案，当前场次缺证仍然要停。代价是维护多种索引和版本关系，小样本环境可以用精确查询复现业务条件。

代码见 [lot-search.ts](../apps/api/src/adapters/lot-search.ts)、[ragflow.ts](../apps/api/src/adapters/ragflow.ts) 和 [policy-graph.ts](../apps/api/src/agent/policy-graph.ts)。

## 05 · 从固定入库工作流到有边界的文档 Agent

固定的解析、分段、校验和索引流程适合已知模板。未知排版、跨页表格和扫描页会导致条款缺字或丢失限制条件。对整份文件反复 OCR 成本较高，也会改变原本可靠的段落。

保留固定流程作为主干。宿主只把有疑问的局部、允许的动作和剩余预算交给决策步骤。模型可以选择条款处理、表格处理、重读页面或请求帮助。工具返回后再判断结果是否可用。宿主验证页码、文档摘要、适用范围和质量，冲突或无法验证就进入复核。检索反馈用于检查候选片段，审批和发布独立执行。

成本来自额外模型轮次、OCR 和人工复核。通过 `pnpm demo:ingestion` 对比四条路径。真实模型需要另行配置。代码见 [document-agent.ts](../apps/ingestion/src/document-agent.ts)、[feedback.ts](../apps/ingestion/src/feedback.ts) 和 [releases.ts](../apps/ingestion/src/releases.ts)。

## 06 · 用持久化任务和显式确认管理副作用

浏览器断开不能代表业务失败。客服插问、Worker 重启和确认回执丢失都可能带来重复写入。服务模式将任务、事件、草稿和检查点分开管理。Worker 领取任务时持有租约，恢复时检查归属和版本。重复的已确认请求应返回已有回执。

额外的数据库写入会增加运维负担。针对重要路径追踪耗时、调用量、终止原因和重试次数，按预算限制执行。异步化适合可恢复工作，普通目录读取不必创建长任务。接入外部 CRM 后还需验证对方的幂等接口和失败补偿。

代码见 [worker.ts](../apps/api/src/agent/worker.ts)、[form-repository.ts](../apps/api/src/repositories/form-repository.ts) 和 [tracing.ts](../apps/api/src/adapters/tracing.ts)。

## 07 · 按访问量运行演示服务

小规模试用的访问时间分散，长期维持独立 GPU、检索集群和空闲 Worker 成本偏高。演示环境把目录、知识向量、任务和检查点放在同一个 Neon 数据库，保留按专场过滤、资料复核和多 Agent 任务依赖。检索样本很小，采用精确余弦距离计算，避免维护近似向量索引。后续扩大规模时应先复测召回率、扫描成本与超时。

一次请求可以启动多个有租约的 Worker。函数退出后数据库保留进度，下一次入队或读取活跃会话时再检查未完成任务。需要无人访问也按时完成的批处理仍用独立 Worker。云端模型调用按日预留次数，重排出错时沿用召回顺序。详见[运行和验证方式](vercel.md)。
