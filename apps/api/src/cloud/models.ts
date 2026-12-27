import { AgentError, integerSetting } from '../agent/errors.js';

export const astra = 'gpt-6.3-astra';
export const sol = 'gpt-6.2-sol';
export const embeddingModel = 'text-embedding-3-small';
export type DemoModel = typeof astra | typeof sol | typeof embeddingModel;

const complex = new Set([
  'customer_plan',
  'research_plan',
  'customer_plan_v2',
  'supervisor_synthesis',
  'grounded_answer',
]);

export function demoModel(env: NodeJS.ProcessEnv, operation: string) {
  const model = complex.has(operation)
    ? env.OPENAI_REASONING_MODEL?.trim() || astra
    : env.OPENAI_CHAT_MODEL?.trim() || sol;
  if (model !== astra && model !== sol)
    throw new AgentError('AGENT_CONFIG', '演示模型未配置费用标准。');
  return model;
}

export function demoRequest(env: NodeJS.ProcessEnv, operation: string, limit?: number) {
  const model = demoModel(env, operation);
  const planning = complex.has(operation);
  const timeout = planning
    ? integerSetting(env, 'MODEL_TIMEOUT_MS', 20_000, 30_000)
    : integerSetting(env, 'FAST_MODEL_TIMEOUT_MS', 12_000, 20_000);
  // max_output_tokens includes reasoning. Small JSON results need room for both.
  const maxOutputTokens = Math.max(1024, limit ?? (planning ? 4096 : 2048));
  return { model, timeout, maxOutputTokens } as const;
}
