import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RuntimeError, type StructuredModel } from '@auction/agent-runtime';
import { ensurePrivateGraph } from './private-graph.js';
import { digest } from './queue-snapshot.js';
import type { Host } from './document-agent.js';
import { ingestionModel } from './model.js';

// Exercise the real graph with synthetic, pre-parsed pages. There are no source
// files, index credentials, publication permissions or persistent job records.
ensurePrivateGraph();
const { prepareDocument } = await import('./document-agent.js');
const { inspectDocling } = await import('./ragflow-stage.js');
const online = process.argv.includes('--model');
const keyName = process.env.MODEL_PROVIDER === 'openai' ? 'OPENAI_API_KEY' : 'DEEPSEEK_API_KEY';
if (online && !process.env[keyName]?.trim()) throw Error('模型模式需要 ' + keyName + '。');

const simulated: StructuredModel = {
  async generate(_name, schema, _system, request, signal) {
    signal.throwIfAborted();
    const { input, history } = z
      .object({
        input: z.object({
          allowed: z.array(z.string()),
          observation: z.object({
            tableCount: z.number().optional(),
            issue: z.string().optional(),
          }),
        }),
        history: z.array(z.object({ name: z.string(), output: z.object({ status: z.string() }) })),
      })
      .parse(request);
    const last = history.at(-1);
    if (last)
      return schema.parse(
        last.output.status === 'valid'
          ? { type: 'finish', result: last.name }
          : { type: 'request_help', reason: '无法验证修复结果' },
      );
    const action = input.observation.issue
      ? 'ocr_page'
      : input.observation.tableCount
        ? 'use_tables'
        : 'use_clauses';
    return schema.parse(
      input.allowed.includes(action)
        ? { type: 'call_tool', name: action, input: {} }
        : { type: 'request_help', reason: '没有匹配的工具' },
    );
  },
};

const cases = [
  {
    label: '已知模板',
    template: 'rules',
    text: '第一章 提货\n第一条 请核对结算凭证。\n第二条 请核对拍品编号。',
  },
  { label: '未知版式', template: 'auto', text: '|项目|条件|\n|---|---|\n|查验|出示凭证|' },
  { label: '文字层缺失', template: 'rules', text: '' },
  { label: '适用范围冲突', template: 'rules', text: '本说明仅适用于另一专场。' },
] as const;

for (const item of cases) {
  const hash = digest(item.text);
  const page = inspectDocling({
    format: 'pdf',
    digest: hash,
    blocks: [{ location: 'page:1', text: item.text }],
  });
  const decisions: NonNullable<Host['decisions']> = [];
  const events: string[] = [];
  let calls = 0;
  let tokens = 0;
  const provider = online
    ? ingestionModel(process.env, (usage) => {
        tokens += usage.input + usage.output;
      })
    : simulated;
  const host: Host = {
    decisions,
    signal: AbortSignal.timeout(45000),
    deadline: Date.now() + 45000,
    claim: {
      jobId: randomUUID(),
      itemId: randomUUID(),
      token: randomUUID(),
      attempt: 1,
      contentHash: hash,
      documentIndex: 0,
      sourceKey: 'sample',
    },
    journal: {
      model: {
        async generate(name, schema, system, input, signal, options) {
          if (calls >= 4) throw new RuntimeError('BUDGET_EXHAUSTED');
          calls++;
          return provider.generate(name, schema, system, input, signal, options);
        },
      },
      async perform(_kind, name, _input, schema, run) {
        events.push(name);
        return schema.parse(await run(() => {}));
      },
      async note(name) {
        events.push(name);
      },
    },
  };
  const result = await prepareDocument(
    host,
    page,
    async (page) => ({ page, digest: hash, blank: false, text: '提货前请核对结算凭证。' }),
    { template: item.template, scope: { kind: 'general' } },
  );
  const issues = result.quality.issues.map((issue) => issue.code);
  console.log(
    JSON.stringify({
      case: item.label,
      planner: online ? 'model' : 'simulated',
      ocr: 'fixture',
      calls,
      tokens,
      events,
      decisions: decisions.map(({ selected, result }) => ({ selected, result })),
      blocks: result.blocks.length,
      issues,
      outcome: issues.length ? 'review' : 'candidate',
    }),
  );
  if (
    !online &&
    (item.label === '适用范围冲突' ? !issues.includes('scope_conflict') : issues.length > 0)
  )
    process.exitCode = 1;
}
