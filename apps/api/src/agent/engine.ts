import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { Pool, type PoolClient } from 'pg';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import { createOnlineLots } from '../adapters/lot-client.js';
import type { LotSearch } from '../adapters/lot-search.js';
import { createStructuredModel, modelKey, type StructuredModel } from '../adapters/deepseek.js';
import { createSearch } from '../cloud/search.js';
import { createEmbedder } from '../cloud/embeddings.js';
import { createLazyPool } from '../db/pool.js';
import { createKnowledgeRetriever, type KnowledgeRetriever } from '../adapters/ragflow.js';
import { createKnowledgeReranker, type KnowledgeReranker } from '../adapters/tei-reranker.js';
import { answerFastKnowledge } from '../tools/knowledge.js';
import {
  createReviewedFaqLookup,
  isSimpleKnowledgeQuestion,
  type ReviewedFaqLookup,
} from '../tools/reviewed-faq.js';
import { AgentError, bounded, checkAbort, integerSetting } from './errors.js';
import { TaskPlanDispatched, type AgentAnswer, type AgentEngine } from './ports.js';
import { meteredTool, supervisorModel } from './online-runtime.js';
import { guideContext, reviewedGuidance, type GuideIndex } from './guide-response.js';
import { customerResponse } from './customer-response.js';
import { asksForPreferredSessions, preferenceReply } from './preferences.js';
import { redactContacts } from '../tools/contact-text.js';
import { executeReadTask } from './read-task.js';
import { executeAgentGraph } from './form-engine.js';
import { ConversationError } from '../repositories/conversation-repository.js';

export type EngineDependencies = {
  model: StructuredModel;
  retriever: KnowledgeRetriever;
  lots?: LotSearch | undefined;
  auctions: AuctionRepository;
  checkpointer: BaseCheckpointSaver;
  maxTasks?: number;
  maxTools?: number;
  toolTimeout?: number;
  reranker?: KnowledgeReranker | 'gpt' | undefined;
  findReviewedFaq?: ReviewedFaqLookup;
  guides?: GuideIndex | undefined;
  validateModel?: () => void;
};

type TaskEngine = AgentEngine &
  Required<Pick<AgentEngine, 'executeTask' | 'executeConsultation' | 'writeResponse'>>;

// The local desk and tests supply in-memory ports. The service factory below uses PostgreSQL.
export function createCheckpointedEngine(deps: EngineDependencies): TaskEngine {
  return {
    async execute(input, options) {
      const { signal, emit } = options;
      checkAbort(signal);
      const config = {
        configurable: { thread_id: input.checkpointId ?? input.runId },
        signal,
        recursionLimit: 40,
      };
      if (!input.resume && (!input.checkpointId || input.chatFollowUp)) {
        if (input.memory) {
          const answer = preferenceReply(input.memory.preferences, redactContacts(input.input));
          if (answer && !(await deps.checkpointer.getTuple(config))) {
            const result = { answer, sources: [] };
            return asksForPreferredSessions(input.input)
              ? customerResponse(deps.model, { question: input.input, results: [result] }, options)
              : result;
          }
        }
        const faq = deps.findReviewedFaq
          ? await meteredTool(options, 'reviewed_faq', signal, (s) =>
              deps.findReviewedFaq!(input.input, s),
            )
          : null;
        const context = !faq && !input.reference && deps.guides && guideContext(input);
        if (context && deps.guides && !(await deps.checkpointer.getTuple(config))) {
          const guide = await reviewedGuidance(context, deps.guides, deps.model, options);
          if (guide) return guide;
        }
        const simpleKnowledge = isSimpleKnowledgeQuestion(input.input);
        if ((faq || simpleKnowledge) && !(await deps.checkpointer.getTuple(config))) {
          checkAbort(signal);
          const taskId = 'knowledge';
          await emit({
            type: 'task.started',
            message: '正在查找资料。',
            taskId,
            taskType: 'knowledge',
          });
          checkAbort(signal);
          let result: AgentAnswer;
          if (faq) {
            const { answer, details, source } = faq;
            if (details && process.env.KNOWLEDGE_RELEASES !== 'database')
              await emit({ type: 'answer.preview', message: answer, taskId: null });
            result = { answer: details ? `${answer}\n\n${details}` : answer, sources: [source] };
          } else
            result = await answerFastKnowledge(
              input.input,
              supervisorModel(deps.model, options),
              deps.retriever,
              signal,
              {
                runtimeOptions: options,
                reranker: deps.reranker,
                deadlineAt: options.responseDeadlineAt,
              },
            );
          checkAbort(signal);
          if (input.chatFollowUp && result.feedback === 'feedback')
            throw new AgentError('CHAT_QUESTION_FAILED', '这次没有查到结果，可以重试回答。');
          await emit({ type: 'task.completed', message: '本项查询处理结束。', taskId });
          checkAbort(signal);
          return faq
            ? result
            : customerResponse(deps.model, { question: input.input, results: [result] }, options);
        }
      }
      deps.validateModel?.();
      return executeAgentGraph(deps, input, options);
    },
    writeResponse(draft, options) {
      return customerResponse(deps.model, draft, options);
    },
    executeTask(task, dependencies, options) {
      return executeReadTask(deps, task, dependencies, options);
    },
    executeConsultation(input, task, dependencies, options) {
      return executeAgentGraph(deps, input, options, { task, dependencies });
    },
    async close() {},
  };
}

export function createAgentEngine(
  auctionRepository: AuctionRepository,
  concurrency = 1,
): TaskEngine {
  let engine: TaskEngine | undefined;
  let pool: Pool | undefined;
  const searchPool = createLazyPool();
  let lots: ReturnType<typeof createOnlineLots>;
  function getEngine() {
    if (!engine) {
      const env = process.env;
      if (!env.CHECKPOINT_DATABASE_URL)
        throw new AgentError('AGENT_NOT_CONFIGURED', '智能服务配置不完整。');
      const maxTasks = integerSetting(env, 'MAX_TASKS_PER_MESSAGE', 5, 5);
      const maxTools = integerSetting(env, 'MAX_TOOL_CALLS_PER_RUN', 8, 8);
      const toolTimeout = integerSetting(env, 'TOOL_TIMEOUT_MS', 15000, 60000);
      const cloud = env.AUCTION_PROFILE === 'vercel';
      const search = cloud ? createSearch(searchPool.get(), createEmbedder(env)) : undefined;
      const reranker = cloud ? 'gpt' : createKnowledgeReranker(env);
      pool = new Pool({
        connectionString: env.CHECKPOINT_DATABASE_URL,
        // Each active run pins a lock session while its graph reads and writes checkpoints.
        max: 3 * concurrency,
        application_name: 'auction-worker-checkpoint',
        connectionTimeoutMillis: cloud ? 10000 : 3000,
        query_timeout: 6000,
        statement_timeout: 5000,
      });
      pool.on('error', () => {});
      lots = cloud ? undefined : createOnlineLots(env);
      engine = createCheckpointedEngine({
        lots: search?.lots ?? lots,
        model: createStructuredModel(),
        retriever: search?.retriever ?? createKnowledgeRetriever(),
        auctions: auctionRepository,
        checkpointer: new PostgresSaver(pool, undefined, { schema: 'workflow' }),
        maxTasks,
        maxTools,
        toolTimeout,
        reranker,
        guides: search?.guides,
        findReviewedFaq: search?.findReviewedFaq ?? createReviewedFaqLookup(env),
        validateModel: () => {
          if (!modelKey(env)) throw new AgentError('AGENT_NOT_CONFIGURED', '智能服务配置不完整。');
        },
      });
    }
    return engine;
  }

  async function withCheckpointLock(
    checkpointKey: string,
    signal: AbortSignal,
    run: (active: TaskEngine) => ReturnType<AgentEngine['execute']>,
  ) {
    const active = getEngine();
    // Keep the legacy namespace for in-flight runs; task graphs use their own checkpoint key.
    // A session advisory lock fences checkpoint writes across expired worker leases.
    // The old worker holds it until its graph promise has settled after cancellation.
    let client: PoolClient | undefined;
    let locked = false;
    let discard = false;
    try {
      client = await pool!.connect();
      const deadline = Date.now() + 60000;
      while (!locked) {
        checkAbort(signal);
        if (Date.now() >= deadline)
          throw new AgentError('CHECKPOINT_BUSY', '运行正在恢复，请稍后重试。');
        // Do not race a query against abort: it could acquire a session lock after
        // the client was returned to the pool. SQL/query timeouts bound this await.
        try {
          const result = await client.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
            [`auction:qa-v1:${checkpointKey}`],
          );
          locked = result.rows[0]?.locked ?? false;
        } catch (error) {
          discard = true;
          throw error;
        }
        checkAbort(signal);
        if (!locked)
          await bounded(
            signal,
            1000,
            () => new Promise<void>((resolve) => setTimeout(resolve, 250)),
          );
      }
      checkAbort(signal);
      return await run(active);
    } catch (error) {
      if (error instanceof AgentError || error instanceof TaskPlanDispatched) throw error;
      if (error instanceof ConversationError) {
        const codes: Record<string, string> = {
          FORM_ALREADY_OPEN: 'FORM_ALREADY_OPEN',
          FORM_VALIDATION: 'FORM_VALIDATION',
          FORM_VERSION_CONFLICT: 'INVALID_RESUME',
          FORM_RESUME_MISMATCH: 'INVALID_RESUME',
          FORM_INTERRUPT_CONFLICT: 'INVALID_RESUME',
          FORM_CLOSED: 'INVALID_RESUME',
          FORM_RESUME_LIMIT: 'FORM_LIMIT',
          FORM_NOT_FOUND: 'FORM_UNAVAILABLE',
          RUN_LEASE_LOST: 'RUN_CANCELLED',
          RUN_NOT_FOUND: 'RUN_CANCELLED',
        };
        throw new AgentError(
          codes[error.code] ?? 'FORM_UNAVAILABLE',
          '表单操作未能完成，请重新读取当前表单。',
        );
      }
      throw new AgentError('CHECKPOINT_UNAVAILABLE', '运行存储暂不可用，请确认检查点已初始化。');
    } finally {
      if (client && locked && !discard) {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
            `auction:qa-v1:${checkpointKey}`,
          ]);
        } catch {
          discard = true;
        }
      }
      client?.release(discard);
    }
  }
  return {
    execute(input, options) {
      return withCheckpointLock(input.runId, options.signal, (active) =>
        active.execute(input, options),
      );
    },
    writeResponse(draft, options) {
      return getEngine().writeResponse(draft, options);
    },
    executeTask(task, dependencies, options) {
      return getEngine().executeTask(task, dependencies, options);
    },
    executeConsultation(input, task, dependencies, options) {
      return withCheckpointLock(input.checkpointId ?? input.runId, options.signal, (active) =>
        active.executeConsultation(input, task, dependencies, options),
      );
    },
    async close() {
      await Promise.all([pool?.end(), lots?.close(), searchPool.close()]);
    },
  };
}
