import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import { z } from 'zod';
import {
  resumeFormSchema,
  answerSourceSchema,
  type ConsultationPatch,
  type FormDraft,
  type ResumeFormInput,
} from '@auction/contracts';
import type { EngineDependencies } from './engine.js';
import {
  executionModeOf,
  type AgentAnswer,
  type AgentEngine,
  type AgentWaiting,
  type RunInput,
  TaskPlanDispatched,
  type TaskDependencyResult,
} from './ports.js';
import { consultationPlan, continuationPlan, continuationRequest } from './continuation.js';
import { planResearch } from './research-plan.js';
import { customerResponse } from './customer-response.js';
import { composeAnswer } from './answer-composer.js';
import { AgentError, checkAbort } from './errors.js';
import { recordOperation } from '../adapters/tracing.js';
import { formValidationMessages } from '../repositories/form-validation.js';
import { formTaskSchema, planFormTasks, type FormTask } from './form-planner.js';
import {
  planTasks,
  consultationIntent,
  scheduleTask,
  conditionMet,
  consultationPermitted,
  isConsultationStart,
  type PlanOrder,
} from './planner.js';
import { supervisorModel, onlineRuntime, runtimeFailure } from './online-runtime.js';
import { executeReadTask, taskDependencies } from './read-task.js';
import { extractFormFields, orderedMissing, resolveSessionName } from '../tools/form-fields.js';

const State = Annotation.Root({
  input: Annotation<RunInput>(),
  tasks: Annotation<FormTask[]>(),
  index: Annotation<number>(),
  attempts: Annotation<number>(),
  retries: Annotation<number>(),
  retry: Annotation<boolean>(),
  results: Annotation<TaskDependencyResult[]>(),
  final: Annotation<AgentAnswer | null>(),
  draft: Annotation<FormDraft | null>(),
  hint: Annotation<string>(),
  activeResume: Annotation<ResumeFormInput | null>(),
  lastResumeRequestId: Annotation<string | null>(),
  patch: Annotation<ConsultationPatch>(),
  resumeCount: Annotation<number>(),
});
const interruptPayloadSchema = z.object({
  draftId: z.uuid(),
  draftVersion: z.number().int().positive(),
  prompt: z.string(),
  sources: z.array(answerSourceSchema).max(50).default([]),
});
const labels: Record<string, string> = {
  name: '称呼',
  contact: '联系方式',
  auctionSessionId: '专场',
  question: '咨询内容',
  consent: '联系同意',
};
function recorded(draft: FormDraft, patch: ConsultationPatch) {
  const items = Object.keys(patch).map((key) =>
    key === 'auctionSessionId' && draft.fields.auctionSessionId && draft.auctionSessionTitle
      ? `专场「${draft.auctionSessionTitle}」`
      : labels[key],
  );
  return items.length ? `已记录：${items.join('、')}。` : '没能识别出需要补充的内容。';
}
function prompt(draft: FormDraft, hint: string) {
  const questions = {
    auctionSessionId: '您想咨询哪个专场？直接告诉我名称，或从目录中选择。',
    question: '您想咨询什么问题？比如保证金怎么缴、能否委托竞拍。',
    name: '怎么称呼您？可以使用昵称。',
    contact: '请回复演示邮箱 guest@example.com，无需提供真实联系方式。',
  };
  const [next] = orderedMissing(draft.missing);
  const ask =
    next && next !== 'consent'
      ? questions[next]
      : draft.fields.consent === true
        ? '请核对预约信息，点击“确认提交”后会生成演示回执。'
        : '请核对预约信息。如需修改，直接告诉我。确认无误后，请先同意联系，再点击“确认提交”。';
  return `${hint ? `${hint}\n` : ''}${ask}`;
}
function validationHint(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error) || typeof error.code !== 'string')
    return undefined;
  return Object.hasOwn(formValidationMessages, error.code)
    ? formValidationMessages[error.code as keyof typeof formValidationMessages]
    : undefined;
}
type Snapshot = { tasks: readonly { interrupts?: readonly { id?: string; value?: unknown }[] }[] };
function waitingFrom(snapshot: Snapshot): AgentWaiting | null {
  const pending = snapshot.tasks.flatMap((t) => t.interrupts ?? []);
  if (!pending.length) return null;
  if (pending.length !== 1 || !pending[0]?.id)
    throw new AgentError('CHECKPOINT_INVALID', '中断检查点不匹配。');
  return {
    waiting: { interruptId: pending[0].id, ...interruptPayloadSchema.parse(pending[0].value) },
  };
}

export async function executeAgentGraph(
  deps: EngineDependencies,
  input: RunInput,
  options: Parameters<AgentEngine['execute']>[1],
  consultation?: { task: FormTask; dependencies: TaskDependencyResult[] },
): Promise<AgentAnswer | AgentWaiting> {
  const { signal, emit, forms } = options;
  checkAbort(signal);
  const mode = executionModeOf(input);
  if (mode === 'read_only' && input.resume)
    throw new AgentError('INVALID_RESUME', '只读问答不能恢复预约草稿。');
  if (
    consultation &&
    (mode === 'read_only' ||
      !input.checkpointId ||
      input.checkpointId === input.runId ||
      !formTaskSchema.safeParse(consultation.task).success ||
      consultation.task.type !== 'consultation')
  )
    throw new AgentError('INVALID_PLAN', '预约任务需要独立检查点和预约执行权限。');
  const plan = (order: PlanOrder, source: RunInput) => {
    const maximum = deps.maxTasks ?? 5;
    if (mode === 'read_only' && source.consultationSession) {
      const selected = consultationPlan(source.input, source.consultationSession, maximum);
      if (selected) return Promise.resolve(selected);
    }
    const planner = onlineRuntime(
      'supervisor',
      options,
      { kind: 'planning', runId: source.runId },
      z.array(formTaskSchema),
      [],
    ).wrapModel(deps.model);
    if (deps.guides && consultationIntent(source.input) === 'none') {
      const ref = continuationRequest(source.input);
      if (ref && ref.kind !== 'page' && ref.index !== undefined) {
        const selected = continuationPlan(source.input, source.reference, maximum);
        if (selected) return Promise.resolve(selected);
      }
      const direct = scheduleTask(source.input, new Date());
      if (direct) return Promise.resolve([direct]);
      return planResearch(planner, source, signal, maximum, order).catch(runtimeFailure);
    }
    return (
      mode === 'read_only'
        ? planTasks(planner, source, signal, maximum, new Date(), order)
        : planFormTasks(planner, source, signal, maximum, order)
    ).catch(runtimeFailure);
  };
  const runtime = () => {
    if (mode === 'read_only') throw new AgentError('INVALID_PLAN', '只读问答不能操作预约草稿。');
    if (!forms) throw new AgentError('FORM_UNAVAILABLE', '表单服务尚未配置。');
    return forms;
  };
  const visibleResults = (state: typeof State.State) =>
    state.results.filter(
      (r) => state.tasks.find((t) => t.taskId === r.taskId)?.visibility !== 'internal',
    );
  function eligible(task: FormTask, results: TaskDependencyResult[]) {
    if (!task.runWhen) return true;
    const target = results.find((d) => d.taskId === task.runWhen!.task);
    if (!target || !('schemaVersion' in target)) return false;
    const { question, ...domain } = target;
    return Boolean(question) && conditionMet(task, domain);
  }
  const route = (state: typeof State.State): 'reserve' | 'form_prepare' | 'skip' | 'finish' => {
    const task = state.tasks[state.index];
    if (!task) return 'finish';
    if (task.type !== 'consultation') return 'reserve';
    if (!consultation && !eligible(task, state.results)) return 'skip';
    return 'form_prepare';
  };
  const graph = new StateGraph(State)
    .addNode('plan', async (state) => {
      const tasks = consultation ? [consultation.task] : await plan('dependency', state.input);
      if (!consultation)
        await emit({
          type: 'plan.ready',
          message: `已拆分为${tasks.length}项任务。`,
          taskId: null,
        });
      return {
        tasks,
        index: 0,
        attempts: 0,
        retries: 0,
        retry: false,
        results: [],
        final: null,
        draft: null,
        hint: '',
        activeResume: null,
        lastResumeRequestId: null,
        patch: {},
        resumeCount: 0,
      };
    })
    .addNode('skip', (state) => ({ index: state.index + 1 }))
    .addNode('reserve', (state) => {
      checkAbort(signal);
      if (state.attempts >= (deps.maxTools ?? 8))
        throw new AgentError('TOOL_BUDGET', '调用次数达到上限。');
      return { attempts: state.attempts + 1 };
    })
    .addNode('execute', async (state) => {
      checkAbort(signal);
      const task = state.tasks[state.index]!;
      await emit({
        type: 'task.started',
        message: task.type === 'knowledge' ? '正在检索资料。' : '正在处理查询。',
        taskId: task.taskId,
        taskType: task.type,
      });
      let result: AgentAnswer;
      try {
        result = await executeReadTask(deps, task, state.results, options);
      } catch (error) {
        checkAbort(signal);
        if (error instanceof AgentError && error.retryable && state.retries < 1)
          return { retry: true, retries: state.retries + 1 };
        if (input.chatFollowUp)
          throw new AgentError('CHAT_QUESTION_FAILED', '这次没有查到结果，可以重试回答。');
        result = {
          answer: '本项查询暂不可用，当前无法确认结果，请稍后重试。',
          sources: [],
          feedback: 'feedback',
        };
      }
      await emit({ type: 'task.completed', message: '本项查询处理结束。', taskId: task.taskId });
      return {
        results: [...state.results, { ...result, taskId: task.taskId, question: task.question }],
        index: state.index + 1,
        retries: 0,
        retry: false,
      };
    })
    .addNode('form_prepare', async (state) => {
      checkAbort(signal);
      const task = state.tasks[state.index]!;
      if (!consultation)
        await emit({
          type: 'task.started',
          message: '正在准备预约。',
          taskId: task.taskId,
          taskType: task.type,
        });
      const dependencies = taskDependencies(task, consultation?.dependencies ?? state.results);
      if (!consultationPermitted(state.input.input, task) || !eligible(task, dependencies))
        throw new AgentError('INVALID_PLAN', '预约权限或前置结果无效。');
      let extracted: Awaited<ReturnType<typeof extractFormFields>> = {};
      try {
        if (!isConsultationStart(state.input.input))
          extracted = await extractFormFields(
            supervisorModel(deps.model, options),
            state.input.input,
            {
              task: task.question,
              dependencies: dependencies.map(({ taskId, question, answer, sources }) => ({
                taskId,
                question,
                answer,
                sources,
              })),
            },
            signal,
          );
      } catch (error) {
        checkAbort(signal);
        if (!(error instanceof AgentError)) throw error;
      }
      const { auctionSessionName, ...fields } = extracted;
      if (task.schemaVersion === 2) {
        // A recommendation alone is not a choice by the visitor.
        const selected = dependencies.flatMap((d) =>
          'data' in d && d.data.kind === 'session_list' && d.data.mode === 'detail'
            ? d.data.sessions
            : [],
        );
        const stated =
          state.input.input
            .match(/(?:demo-[a-z0-9-]{1,70}|ax-\d{4}-[a-z]{2}\d{3}-\d{3}-\d{3})/giu)
            ?.map((id) => id.toLowerCase()) ?? [];
        if (
          fields.auctionSessionId &&
          (stated.length !== 1 || stated[0] !== fields.auctionSessionId)
        )
          delete fields.auctionSessionId;
        if (task.runWhen) {
          delete fields.auctionSessionId;
          const trigger = dependencies.find((d) => d.taskId === task.runWhen!.task);
          const policy =
            trigger && 'data' in trigger && trigger.data.kind === 'policy'
              ? trigger.data
              : undefined;
          const only = policy?.coverage.length === 1 ? policy.coverage[0]!.scope : undefined;
          if (
            only &&
            selected.length === 1 &&
            selected[0]!.sessionId === only.sessionId &&
            selected[0]!.eventId === only.eventId &&
            (!stated.length || (stated.length === 1 && stated[0] === only.sessionId))
          )
            fields.auctionSessionId = only.sessionId;
        }
      }
      if (!task.runWhen && !fields.auctionSessionId && auctionSessionName) {
        const id = await resolveSessionName(
          deps.auctions,
          state.input.input,
          auctionSessionName,
          signal,
        );
        if (id) fields.auctionSessionId = id;
      }
      const draft = await runtime().ensure(fields);
      checkAbort(signal);
      return {
        draft,
        hint: draft.fields.auctionSessionId
          ? recorded(draft, { auctionSessionId: draft.fields.auctionSessionId })
          : '',
      };
    })
    .addNode('form_wait', (state) => {
      checkAbort(signal);
      if (!state.draft) throw new AgentError('CHECKPOINT_INVALID', '草稿检查点缺失。');
      const { answer: prior, sources } = composeAnswer(
        state.resumeCount === 0 ? visibleResults(state) : [],
        18000,
      );
      const resumed = resumeFormSchema.parse(
        interrupt({
          draftId: state.draft.id,
          draftVersion: state.draft.version,
          prompt: `${prior ? `${prior}\n\n` : ''}${prompt(state.draft, state.hint)}`,
          sources,
        }),
      );
      if (resumed.expectedVersion !== state.draft.version)
        throw new AgentError('INVALID_RESUME', '恢复版本不匹配。');
      if (state.resumeCount >= 50) throw new AgentError('FORM_LIMIT', '表单修改次数已达上限。');
      return {
        activeResume: resumed,
        lastResumeRequestId: resumed.requestId,
        resumeCount: state.resumeCount + 1,
        hint: '',
        patch: {},
      };
    })
    .addNode('form_parse', async (state) => {
      const resume = state.activeResume;
      if (!resume || resume.action !== 'update')
        throw new AgentError('INVALID_RESUME', '恢复操作不匹配。');
      let candidate: ConsultationPatch = {};
      let hint = '';
      if (resume.text) {
        try {
          const { auctionSessionName, ...fields } = await extractFormFields(
            supervisorModel(deps.model, options),
            resume.text,
            { missing: state.draft && orderedMissing(state.draft.missing) },
            signal,
          );
          candidate = fields;
          if (!candidate.auctionSessionId && auctionSessionName) {
            const id = await resolveSessionName(
              deps.auctions,
              resume.text,
              auctionSessionName,
              signal,
            );
            if (id) candidate.auctionSessionId = id;
          }
        } catch (error) {
          checkAbort(signal);
          if (!(error instanceof AgentError)) throw error;
          hint = '暂时没能识别这条消息，请再说一次。';
        }
      }
      checkAbort(signal);
      return { patch: { ...candidate, ...resume.fields }, hint };
    })
    .addNode('form_apply', async (state) => {
      checkAbort(signal);
      const resume = state.activeResume;
      if (!resume || resume.action !== 'update')
        throw new AgentError('INVALID_RESUME', '恢复操作不匹配。');
      const startedAt = Date.now();
      try {
        const draft = Object.keys(state.patch).length
          ? await runtime().update(resume.requestId, resume.expectedVersion, state.patch)
          : await runtime().read();
        checkAbort(signal);
        await recordOperation('tool', 'form.apply', startedAt, {
          metadata: {
            expectedVersion: resume.expectedVersion,
            fieldCount: Object.keys(state.patch).length,
            version: draft.version,
            missingCount: draft.missing.length,
          },
        });
        return {
          draft,
          activeResume: null,
          hint: state.hint || recorded(draft, state.patch),
        };
      } catch (error) {
        checkAbort(signal);
        const hint = validationHint(error);
        if (!hint) throw error;
        return {
          draft: await runtime().read(),
          activeResume: null,
          hint,
        };
      }
    })
    .addNode('form_submit', async (state) => {
      checkAbort(signal);
      const resume = state.activeResume;
      if (!resume || resume.action !== 'confirm' || resume.confirmed !== true)
        throw new AgentError('INVALID_RESUME', '必须明确确认当前草稿。');
      const startedAt = Date.now();
      try {
        const receipt = await runtime().submit(resume.requestId, resume.expectedVersion);
        checkAbort(signal);
        await recordOperation('tool', 'form.submit', startedAt, {
          metadata: { expectedVersion: resume.expectedVersion },
        });
        const task = state.tasks[state.index]!;
        return {
          results: [
            ...state.results,
            {
              taskId: task.taskId,
              question: task.question,
              answer: `演示咨询预约已保存，回执编号：${receipt.reference}。这不是中国嘉德正式竞买登记。`,
              sources: [],
            },
          ],
          index: state.index + 1,
          activeResume: null,
          draft: await runtime().read(),
          hint: '',
        };
      } catch (error) {
        checkAbort(signal);
        const hint = validationHint(error);
        if (!hint) throw error;
        return {
          draft: await runtime().read(),
          activeResume: null,
          hint,
        };
      }
    })
    .addNode('finish', async (state) => {
      checkAbort(signal);
      const results = visibleResults(state);
      if (options.onCatalogue) {
        const catalogue = results.flatMap(({ question, ...answer }) =>
          question && 'data' in answer && answer.data.kind !== 'policy' ? [answer] : [],
        );
        if (catalogue.length) options.onCatalogue(catalogue);
      }
      // A submitted form is a receipt, never material for a model-generated reply.
      if (
        consultation ||
        state.tasks.some(
          (t) => t.type === 'consultation' && results.some((r) => r.taskId === t.taskId),
        )
      )
        return { final: composeAnswer(results) };
      return {
        final: await customerResponse(
          deps.model,
          { question: input.input, objectives: results.map((t) => t.question), results },
          options,
        ),
      };
    })
    .addEdge(START, 'plan')
    .addConditionalEdges('plan', route)
    .addConditionalEdges('skip', route)
    .addEdge('reserve', 'execute')
    .addConditionalEdges('execute', (state) => (state.retry ? 'reserve' : route(state)))
    .addEdge('form_prepare', 'form_wait')
    .addConditionalEdges('form_wait', (state) =>
      state.activeResume?.action === 'confirm' ? 'form_submit' : 'form_parse',
    )
    .addEdge('form_parse', 'form_apply')
    .addEdge('form_apply', 'form_wait')
    .addConditionalEdges('form_submit', (state) =>
      state.draft?.status === 'submitted' ? route(state) : 'form_wait',
    )
    .addEdge('finish', END)
    .compile({ checkpointer: deps.checkpointer });
  const config = {
    configurable: { thread_id: input.checkpointId ?? input.runId },
    signal,
    recursionLimit: 60,
  };
  const snapshot = await graph.getState(config);
  const saved = snapshot.values as Partial<typeof State.State>;
  checkAbort(signal);
  if (
    saved.input &&
    (saved.input.runId !== input.runId ||
      saved.input.conversationId !== input.conversationId ||
      executionModeOf(saved.input) !== mode)
  )
    throw new AgentError('CHECKPOINT_INVALID', '运行检查点不匹配。');
  if (
    mode === 'read_only' &&
    (saved.tasks?.some((task) => task.type === 'consultation') ||
      snapshot.next.some((node) => node.startsWith('form_')))
  )
    throw new AgentError('CHECKPOINT_INVALID', '只读问答检查点包含预约操作。');
  if (
    consultation &&
    saved.tasks &&
    (saved.tasks.length !== 1 ||
      saved.tasks[0]?.type !== 'consultation' ||
      saved.tasks[0].taskId !== consultation.task.taskId)
  )
    throw new AgentError('CHECKPOINT_INVALID', '预约任务检查点不匹配。');
  if (
    !consultation &&
    options.dispatchTasks &&
    !input.resume &&
    !saved.input &&
    !snapshot.next.length
  ) {
    const tasks = await plan('generated', input);
    checkAbort(signal);
    await options.dispatchTasks(tasks);
    throw new TaskPlanDispatched();
  }
  if (saved.final && !snapshot.next.length) return saved.final;
  const pending = waitingFrom(snapshot);
  let command: Parameters<typeof graph.invoke>[0] = null;
  if (pending) {
    if (!input.resume || input.resume.requestId === saved.lastResumeRequestId) return pending;
    const resume = resumeFormSchema.parse(input.resume);
    if (
      resume.interruptId !== pending.waiting.interruptId ||
      resume.expectedVersion !== pending.waiting.draftVersion
    )
      throw new AgentError('INVALID_RESUME', '恢复目标不匹配。');
    command = new Command({ resume: { [resume.interruptId]: resume } });
  }
  if (saved.input && snapshot.next.includes('execute')) {
    const attempts = saved.attempts ?? 0;
    if (attempts >= (deps.maxTools ?? 8)) throw new AgentError('TOOL_BUDGET', '调用次数达到上限。');
    await graph.updateState(config, { attempts: attempts + 1 }, 'reserve');
  }
  const result = await graph.invoke(
    command ??
      (saved.input
        ? null
        : { input: { ...input, graphVersion: 'agent-v2', executionMode: mode, resume: null } }),
    config,
  );
  checkAbort(signal);
  const latest = await graph.getState(config);
  const waiting = waitingFrom(latest);
  if (waiting) return waiting;
  if (!result.final) throw new AgentError('AGENT_OUTPUT', '运行未生成有效结果。');
  return result.final;
}
