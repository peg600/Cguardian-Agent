import { research } from './research-worker.js';
import type { EngineDependencies } from './engine.js';
import { AgentError, checkAbort } from './errors.js';
import type { FormTask } from './form-planner.js';
import { referencePrompt } from './continuation.js';
import { superviseSynthesis } from './synthesis.js';
import { referencesSale, taskSchema } from './planner.js';
import type { AgentAnswer, RuntimeOptions, TaskDependencyResult } from './ports.js';
import { runtimeFailure, supervisorModel } from './online-runtime.js';
import { executeLot } from './lot-graph.js';
import { executeAuction } from './auction-graph.js';
import { executePolicy } from './policy-graph.js';
import { recordOperation } from '../adapters/tracing.js';

type ReadServices = Pick<
  EngineDependencies,
  'lots' | 'model' | 'auctions' | 'retriever' | 'reranker' | 'toolTimeout' | 'guides'
>;

export function taskDependencies(task: FormTask, results: TaskDependencyResult[]) {
  return task.dependsOn.map((id) => {
    const result = results.find((entry) => entry.taskId === id);
    if (!result) throw new AgentError('INVALID_PLAN', '前置任务结果缺失。');
    return result;
  });
}

export async function executeReadTask(
  deps: ReadServices,
  task: FormTask,
  results: TaskDependencyResult[],
  options: RuntimeOptions,
): Promise<AgentAnswer> {
  checkAbort(options.signal);
  const parsed = taskSchema.safeParse(task);
  if (!parsed.success) throw new AgentError('INVALID_PLAN', '只读处理器收到无效任务。');
  const read = parsed.data;
  const dependencies = taskDependencies(read, results);
  if (read.research) return research(deps, read, dependencies, options);
  if (read.type === 'synthesis')
    return superviseSynthesis(
      read,
      dependencies,
      supervisorModel(deps.model, options),
      options.signal,
    );
  if (read.type === 'knowledge' || read.type === 'auction') {
    const startedAt = Date.now();
    const execute =
      read.type === 'knowledge' ? executePolicy : read.arguments.lot ? executeLot : executeAuction;
    const result = await execute(deps, read, dependencies, options).catch(runtimeFailure);
    if ('outcome' in result)
      await recordOperation('chain', `domain.${read.type}.${result.outcome}`, startedAt, {
        metadata: { dependencies: dependencies.length, sources: result.sources.length },
      });
    return result;
  }
  return {
    answer:
      read.schemaVersion && read.question === referencePrompt
        ? read.question
        : read.schemaVersion && referencesSale(read.question)
          ? '请提供具体的拍场名称或日期，以便核对该场适用的规定。'
          : /画家|作者|图录|拍品|作品|艺术家/u.test(read.question)
            ? '您指的是哪位作者或哪件作品？提供作品名或图录号就可以继续查询。'
            : /支付|竞价|正式登记|报名/u.test(read.question)
              ? '这里可以帮您查询办理流程，实际登记、出价或支付请通过官方渠道操作。'
              : '您想了解哪个专场、拍品或参拍流程？请补充想查询的内容。',
    sources: [],
    feedback: 'feedback',
  };
}
