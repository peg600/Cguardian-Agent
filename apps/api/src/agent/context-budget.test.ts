import { afterEach, expect, it, vi } from 'vitest';
import type { StructuredModel } from '../adapters/deepseek.js';
import { buildPlannerContext, contextLimits, plannerContext } from './context-budget.js';
import { historySnapshotSchema, type ConversationMemory } from './conversation-memory.js';
import { planTasks } from './planner.js';
import { planResearch } from './research-plan.js';
import type { RunInput } from './ports.js';

const now = new Date('2026-12-27T08:00:00Z');
const pair = (question: string, answer: string): RunInput['history'] => [
  { role: 'user', content: question },
  { role: 'assistant', content: answer },
];
const preferences = { city: '北京', category: '瓷器', budgetMax: 100000 } as const;
const memory: ConversationMemory = {
  preferences,
  lastResult: {
    kind: 'sessions',
    expiresAt: +now + 1,
    items: [{ eventId: 'demo-autumn', sessionId: 'demo-ink', title: '墨韵清赏' }],
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('retains four ordered exchanges after a hundred turns, separately from the current question', async () => {
  const history = Array.from({ length: 100 }, (_, i) => pair('问题' + i, '答案' + i)).flat();
  const input = {
    runId: 'a',
    conversationId: 'b',
    input: '能否推荐一场瓷器专场？',
    history,
    memory,
  };
  const bodies: unknown[] = [];
  await planTasks(
    {
      async generate(_name, schema, _system, body) {
        bodies.push(body);
        return schema.parse({
          tasks: [
            {
              type: 'clarify',
              taskId: 'a',
              dependsOn: [],
              question: '请说明',
              arguments: {
                q: null,
                city: null,
                category: null,
                dateFrom: null,
                dateTo: null,
                status: null,
                recommend: false,
              },
            },
          ],
        });
      },
    },
    input,
    new AbortController().signal,
    5,
    now,
  );
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({
    question: input.input,
    history: history.slice(-8),
    memory: { preferences, lastResult: { kind: 'sessions', items: [{ title: '墨韵清赏' }] } },
  });
  expect(JSON.stringify(bodies[0])).not.toMatch(/demo-ink|demo-autumn|expiresAt/u);
});

it('bounds continuous Chinese, JSON escapes and special token strings without an orphan reply', () => {
  for (const answer of [
    '这个拍卖会'.repeat(800),
    '🖼️瓷器\\"'.repeat(600),
    '<|endoftext|>'.repeat(300),
  ]) {
    const history = Array.from({ length: 4 }, () => pair('目录的问题', answer)).flat();
    const { fields, metrics } = buildPlannerContext({ history, memory }, now);
    expect(metrics.historyTokens).toBeLessThanOrEqual(contextLimits.history);
    expect(metrics.contextTokens).toBeLessThanOrEqual(contextLimits.total);
    expect(fields.history[0]).toEqual(history.at(-2));
    expect(metrics.droppedMessages).toBeGreaterThan(0);
    expect(JSON.stringify(fields)).not.toContain('\\ud83d');
  }
  const dense = pair('这个拍卖会'.repeat(800), '单独保留会缺少前提的回答');
  const { fields, metrics } = buildPlannerContext({ history: dense, memory }, now);
  expect(metrics.clipped).toBe(true);
  expect(fields.history).toHaveLength(1);
  expect(fields.history[0]?.content.endsWith('…')).toBe(true);
});

it('omits expired, oversized or released lot references without losing the preferences', () => {
  const current = memory.lastResult!;
  const lots = { ...current, kind: 'lots' as const };
  vi.stubEnv('KNOWLEDGE_RELEASES', 'database');
  for (const lastResult of [
    lots,
    { ...current, expiresAt: +now },
    {
      ...current,
      items: Array.from({ length: 25 }, () => ({ ...current.items[0]!, title: '瓷器'.repeat(48) })),
    },
  ]) {
    const { fields, metrics } = buildPlannerContext(
      { history: [], memory: { preferences, lastResult } },
      now,
    );
    expect(fields.memory).toEqual({ preferences });
    expect(metrics.memoryTokens).toBeLessThanOrEqual(500);
  }
});

it('never replays superseded preference turns, raw contacts, or contents in metrics', async () => {
  vi.stubEnv('AUCTION_PROFILE', 'vercel');
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const history = [
    ...pair('我只考虑北京，预算5万，有什么推荐？', '按北京筛选'),
    ...pair('按我的偏好推荐专场', '已按北京筛选。目前没有可推荐的专场。'),
    ...pair('清空我的偏好', '已清空'),
    ...pair('请问 visitor@example.test', '查询完成'),
  ];
  const context = await plannerContext(
    {
      runId: 'x',
      conversationId: 'y',
      input: '下一次呢',
      history,
      memory: { preferences: {} },
      compactedLists: 1,
    },
    now,
  );
  expect(context.history).toEqual(pair('请问 [联系方式]', '查询完成'));
  expect(log).toHaveBeenCalledOnce();
  const line = String(log.mock.calls[0]![0]);
  expect(JSON.parse(line)).toMatchObject({
    event: 'planner.context',
    preferenceCount: 0,
    compactedLists: 1,
    keptMessages: 2,
  });
  expect(line).not.toMatch(/请问|visitor|偏好|北京|查询|example|联系方式/u);
});

it('reads existing jobs and refuses oversized or unknown snapshot fields', () => {
  const history = pair('时间', '上午');
  expect(historySnapshotSchema.parse(history)).toEqual({ history });
  expect(historySnapshotSchema.safeParse(Array(11).fill(history).flat()).success).toBe(false);
  const snapshot = { version: 2, history, memory, compactedLists: 0 };
  expect(historySnapshotSchema.parse(snapshot)).toEqual({ history, memory, compactedLists: 0 });
  expect(
    historySnapshotSchema.safeParse({ ...snapshot, memory: { ...memory, contact: 'private' } })
      .success,
  ).toBe(false);
});

it('passes only catalogue titles from the current consultation to both planners', async () => {
  const selection = {
    sessionId: 'demo-jade',
    eventId: 'demo-autumn',
    title: '玉色流光',
    eventTitle: '秋季雅集',
  };
  const snapshot = {
    version: 2,
    history: [],
    memory,
    compactedLists: 0,
    consultationSession: selection,
  };
  const run = {
    runId: 'a',
    conversationId: 'b',
    input: '我选的专场能不能委托竞拍，需要什么材料？',
    ...historySnapshotSchema.parse(snapshot),
  };
  const calls: { prompt: string; body: unknown }[] = [];
  const model: StructuredModel = {
    async generate(name, schema, prompt, body) {
      calls.push({ prompt, body });
      return schema.parse(
        name === 'research_plan'
          ? {
              goals: [
                { tool: 'sessions', objective: '定位玉色流光', needs: ['专场'], filters: {} },
              ],
            }
          : {
              tasks: [
                {
                  type: 'auction',
                  taskId: 'a',
                  dependsOn: [],
                  question: '定位玉色流光',
                  arguments: {
                    q: '玉色流光',
                    city: null,
                    category: null,
                    dateFrom: null,
                    dateTo: null,
                    status: null,
                    recommend: false,
                  },
                },
              ],
            },
      );
    },
  };
  const signal = new AbortController().signal;
  await planResearch(model, run, signal, 5, 'dependency');
  await planTasks(model, run, signal, 5, now);
  expect(calls).toHaveLength(2);
  for (const { prompt, body } of calls) {
    expect(prompt).toContain('consultationSession');
    expect(body).toMatchObject({
      history: [],
      consultationSession: { title: selection.title, eventTitle: selection.eventTitle },
    });
    expect(JSON.stringify(body)).not.toContain('demo-');
  }
  expect(
    historySnapshotSchema.safeParse({
      ...snapshot,
      consultationSession: { ...selection, name: '访客' },
    }).success,
  ).toBe(false);
});
