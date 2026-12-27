import { MemorySaver } from '@langchain/langgraph';
import { describe, it, expect, vi } from 'vitest';
import type { z } from 'zod';
import { fixtureAuctions, createMemoryForms } from '../../evals/lib/fixtures.js';
import { sampleAutumnCatalogue } from '../db/seeds/sample.js';
import { createCheckpointedEngine } from './engine.js';
import {
  planTasks,
  planFormTasks,
  consultationIntent,
  orderedFormTasks,
  type FormTask,
} from './planner.js';
import { randomUUID } from 'node:crypto';

const { event, sessions } = sampleAutumnCatalogue();
const catalogue = sessions
  .filter((s) => s.category === 'painting')
  .map((s) => ({
    ...s,
    city: event.city,
    eventTitle: event.title,
    venue: event.venue,
    status: 'ended' as const,
  }));
const parent = { ...event, sessionCount: sessions.length, status: 'ended' as const };
const hit = catalogue.find((s) => s.id.endsWith('-024'))!;
const signal = new AbortController().signal;
const args = {
  q: '秋日集·近现代',
  eventQuery: '2026年秋季拍卖会',
  intent: 'session_detail' as const,
  city: '北京',
  category: 'painting' as const,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const a: FormTask = {
  type: 'auction',
  taskId: 'A',
  question: '定位目标拍场',
  dependsOn: [],
  arguments: args,
  visibility: 'internal',
};
const empty = { ...args, q: null, city: null, category: null, eventQuery: null, intent: null };
const b: FormTask = {
  ...a,
  taskId: 'B',
  type: 'knowledge',
  visibility: 'user',
  question: '该专场的保证金是多少？',
  arguments: empty,
  dependsOn: ['A'],
};
const c: FormTask = {
  ...b,
  taskId: 'C',
  type: 'consultation',
  question: '预约核对保证金',
  dependsOn: ['B'],
};
const input = {
  runId: randomUUID(),
  conversationId: randomUUID(),
  graphVersion: 'agent-v2' as const,
  input: '澄怀专场的保证金是多少？如果资料没写清，帮我预约咨询',
  history: [],
};
function propose(tasks: FormTask[]) {
  return {
    async generate<T>(name: string, schema: z.ZodType<T>) {
      if (name === 'customer_plan_v2') return schema.parse({ tasks });
      if (name === 'consultation_fields')
        return schema.parse({ auctionSessionId: 'demo-unrelated' });
      throw new Error('Unexpected model operation ' + name);
    },
  };
}
function fixture() {
  const auctions = fixtureAuctions(catalogue);
  const events = vi
    .spyOn(auctions, 'listEvents')
    .mockResolvedValue({ data: [parent], isDemo: false, total: 1 });
  const detail = vi
    .spyOn(auctions, 'sessionDetail')
    .mockResolvedValue({ data: hit, event: parent });
  const list = vi.spyOn(auctions, 'listSessions');
  const retrieve = vi.fn(async () => []);
  const model = propose([a, b, c]);
  const generate = vi.spyOn(model, 'generate');
  const reserve = vi.fn<(kind: 'tool' | 'model') => Promise<boolean>>(async () => true);
  const engine = createCheckpointedEngine({
    model,
    auctions,
    checkpointer: new MemorySaver(),
    retriever: { retrieve },
  });
  const options = {
    signal,
    runtime: { owner: { kind: 'chat' as const, runId: 'r', taskId: 'A' }, reserve },
  };
  const query = (patch: Partial<FormTask['arguments']> = {}) =>
    engine.executeTask({ ...a, schemaVersion: 2, arguments: { ...args, ...patch } }, [], options);
  return { query, events, detail, list, engine, retrieve, generate, reserve };
}

describe('auction schedule', () => {
  const now = new Date('2026-12-27T16:01:00Z'); // Monday in Beijing
  const direct = (question: string) =>
    planTasks(
      {
        generate: async () => {
          throw new Error('unexpected model call');
        },
      },
      { ...input, input: question },
      signal,
      5,
      now,
      'generated',
    );

  it.each(['最近有哪些拍卖会？', '查询拍卖日程', '近期的拍卖会', '接下来有什么拍卖会？'])(
    'queries ongoing and upcoming events without a time cap or a model call: %s',
    async (question) => {
      const f = fixture();
      const [task] = await direct(question);
      expect(task).toMatchObject({
        type: 'auction',
        arguments: { intent: 'events', status: null, dateFrom: null, dateTo: null },
      });
      f.events.mockResolvedValueOnce({ data: [], total: 0, isDemo: true });
      const result = await f.engine.executeTask(task!, [], { signal });
      expect(result).toMatchObject({ outcome: 'no_match', answer: '当前没有拍卖日程。' });
      expect(f.events.mock.calls[0]?.[0]).toEqual({ page: 1, pageSize: 5, activeOnly: true });
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.list).not.toHaveBeenCalled();
    },
  );
  it('keeps the empty schedule response intact in a full standard conversation', async () => {
    const f = fixture();
    f.events.mockResolvedValueOnce({ data: [], total: 0, isDemo: false });
    const result = await f.engine.execute(
      { ...input, input: '最近有哪些拍卖会？' },
      {
        signal,
        forms: createMemoryForms(input.runId, input.conversationId).runtime,
        emit: async () => {},
      },
    );
    expect(result).toMatchObject({ answer: '当前没有拍卖日程。' });
    expect(f.generate).not.toHaveBeenCalled();
  });
  it.each([
    ['今天有哪些拍卖会？', { dateFrom: '2026-12-28', dateTo: '2026-12-28' }],
    ['本周北京拍卖日程', { dateFrom: '2026-12-28', dateTo: '2027-01-03', city: '北京' }],
    ['下周的拍卖会有哪些？', { dateFrom: '2027-01-04', dateTo: '2027-01-10' }],
    ['历史拍卖会', { status: 'ended' }],
    ['已结束的拍卖会', { status: 'ended' }],
    ['有哪些正在进行的拍卖会？', { status: 'ongoing' }],
    ['即将开始的拍卖会', { status: 'upcoming' }],
  ] as const)('respects the explicit window or status in %s', async (question, filters) => {
    const f = fixture();
    const [task] = await direct(question);
    await f.engine.executeTask(task!, [], { signal });
    expect(f.events.mock.calls[0]?.[0]).toEqual({ page: 1, pageSize: 5, ...filters });
  });
  it('keeps named and explicitly dated lookups available for historical events', async () => {
    const f = fixture();
    const dated = {
      ...empty,
      intent: 'events' as const,
      dateFrom: '2026-11-19',
      dateTo: '2026-11-23',
    };
    const tasks = await planFormTasks(
      propose([{ ...a, arguments: dated, visibility: 'user' }]),
      { ...input, input: '11 月 19 日到 23 日有哪些拍卖会？' },
      signal,
      5,
      'generated',
    );
    await f.engine.executeTask(tasks[0]!, [], { signal });
    expect(f.events.mock.calls[0]?.[0]).toEqual({
      page: 1,
      pageSize: 5,
      dateFrom: dated.dateFrom,
      dateTo: dated.dateTo,
    });
    await f.query({ ...empty, intent: 'events', eventQuery: args.eventQuery });
    expect(f.events.mock.calls[1]?.[0]).toEqual({ q: args.eventQuery, page: 1, pageSize: 5 });
  });
  it('shows schedule entries without raw local links, counts or paging prompts', async () => {
    const f = fixture();
    const [task] = await direct('北京最近有哪些拍卖会？');
    f.events.mockResolvedValueOnce({
      data: [
        {
          ...parent,
          isDemo: true,
          title: '嘉德秋季雅集 · 演示拍卖会',
          venue: '演示艺术中心',
          status: 'ongoing',
        },
        { ...parent, isDemo: true, id: 'demo-next', status: 'upcoming' },
      ],
      total: 2,
      isDemo: true,
    });
    const result = await f.engine.executeTask(task!, [], { signal });
    expect(f.events.mock.calls[0]?.[0]).toEqual({
      page: 1,
      pageSize: 5,
      city: '北京',
      activeOnly: true,
    });
    expect(result.answer).toContain('北京时间');
    expect(result.answer).toContain('进行中');
    expect(result.answer).toContain('即将开始');
    expect(result.answer).toContain('嘉德秋季雅集 · 进行中');
    expect(result.answer).not.toMatch(/演示|示例|页|共 2 场|\/events\//u);
    expect(result).toMatchObject({
      data: { events: [{ title: '嘉德秋季雅集 · 演示拍卖会' }, { title: parent.title }] },
    });
  });
  it('keeps counts internal when fetching subsequent schedule entries', async () => {
    const f = fixture();
    f.events.mockResolvedValueOnce({ data: [parent], total: 6, isDemo: false });
    const last = await f.query({ ...empty, intent: 'events', page: 2 });
    expect(last).toMatchObject({ data: { total: 6, events: [{ eventId: event.id }] } });
    expect(last.answer).toContain(parent.title);
    expect(last.answer).not.toMatch(/页|共 6 场/u);
    f.events.mockResolvedValueOnce({ data: [], total: 6, isDemo: false });
    const missing = await f.query({ ...empty, intent: 'events', page: 3 });
    expect(f.events.mock.calls[1]?.[0]).toEqual({ page: 3, pageSize: 5, activeOnly: true });
    expect(missing).toMatchObject({ outcome: 'no_match', answer: '没有更多符合条件的拍卖会。' });
  });
});

describe('auction graph', () => {
  it('keeps event, category and Beijing date constraints without exposing pagination', async () => {
    const f = fixture();
    const filters = {
      intent: 'sessions' as const,
      q: null,
      dateFrom: '2026-11-01',
      dateTo: '2026-12-31',
      endedBy: '2026-12-31',
      recommend: true,
    };
    const more = catalogue.slice(0, 2).map((s, i) => ({ ...s, id: 'ax-2026-xy001-008-10' + i }));
    f.list
      .mockResolvedValueOnce({ data: catalogue, total: 7, isDemo: false })
      .mockResolvedValueOnce({ data: more, total: 7, isDemo: false })
      .mockResolvedValueOnce({ data: [], total: 7, isDemo: false });
    const first = await f.query({ ...filters, page: 1 });
    const second = await f.query({ ...filters, page: 2 });
    const past = await f.query({ ...filters, page: 3 });
    for (const result of [first, second, past]) {
      expect(result.answer).not.toMatch(/页|共 7 个|列出第|\/sessions\//u);
    }
    expect(first.answer).toContain(catalogue[0]!.title);
    expect(second.answer).toContain(more[0]!.title);
    expect(past).toMatchObject({ outcome: 'no_match' });
    expect(second).toMatchObject({
      data: { total: 7, sessions: more.map((s) => ({ sessionId: s.id })) },
    });
    for (const [i, [q]] of f.list.mock.calls.entries()) {
      expect(q).toMatchObject({
        page: i + 1,
        pageSize: 5,
        eventId: event.id,
        category: 'painting',
        city: '北京',
        dateFrom: filters.dateFrom,
        dateTo: filters.dateTo,
        endedBy: filters.endedBy,
      });
    }
  });
  it('uses three metered catalogue calls, without another model decision, and preserves identifiers', async () => {
    const f = fixture();
    const answer = await f.query();
    expect(f.events.mock.calls[0]?.[0]).toMatchObject({ city: '北京', q: args.eventQuery });
    expect(f.list.mock.calls[0]?.[0]).toMatchObject({
      q: args.q,
      eventId: event.id,
      category: 'painting',
    });
    expect(f.detail.mock.calls[0]?.[0]).toBe(hit.id);
    expect(answer).toMatchObject({
      outcome: 'answered',
      data: { mode: 'detail', sessions: [{ sessionId: hit.id, eventId: event.id }] },
    });
    expect(answer.answer).toContain(event.address);
    expect(answer.answer).toContain(hit.hall);
    expect(answer.answer).not.toContain('/sessions/');
    expect(f.events.mock.calls[0]?.[0]).not.toHaveProperty('activeOnly');
    expect(f.reserve.mock.calls).toEqual([['tool'], ['tool'], ['tool']]);
    expect(f.generate).not.toHaveBeenCalled();
  });
  it('returns a typed event list and asks for clarification on ambiguous parents without broadening filters', async () => {
    const f = fixture();
    expect(await f.query({ intent: 'events', q: null, category: null })).toMatchObject({
      data: { kind: 'event_list', events: [{ eventId: event.id }] },
    });
    f.events.mockResolvedValueOnce({
      total: 2,
      data: [parent, { ...parent, id: 'ax-2025-xy001' }],
      isDemo: false,
    });
    const answer = await f.query();
    expect(answer).toMatchObject({ outcome: 'need_clarification' });
    const policy = await f.engine.executeTask(
      {
        ...b,
        schemaVersion: 2,
        bindings: [{ fromTask: 'A', select: 'sessionScopes', as: 'scope' }],
      },
      [{ ...answer, taskId: 'A', question: a.question }],
      { signal },
    );
    expect(policy).toMatchObject({ outcome: 'need_clarification', sources: [] });
    expect(f.list).not.toHaveBeenCalled();
    expect(f.retrieve).not.toHaveBeenCalled();
    f.events.mockResolvedValueOnce({ total: 0, data: [], isDemo: false });
    expect(await f.query()).toMatchObject({ outcome: 'no_match' });
    expect(f.list).not.toHaveBeenCalled();
  });
  it('never treats a recommendation as a unique detail even if the planner sets both flags', async () => {
    const f = fixture();
    await expect(f.query({ q: null, recommend: true, eventQuery: null })).rejects.toMatchObject({
      code: 'INVALID_PLAN',
    });
    expect(f.reserve).not.toHaveBeenCalled();
    expect(f.detail).not.toHaveBeenCalled();
  });
  it('never chooses the first session or treats a disappeared detail as absence of evidence', async () => {
    const f = fixture();
    expect(await f.query({ q: null })).toMatchObject({ outcome: 'need_clarification' });
    expect(f.detail).not.toHaveBeenCalled();
    f.detail.mockResolvedValueOnce(null);
    await expect(f.query()).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED', retryable: true });
    f.detail.mockResolvedValueOnce({ data: hit, event: { ...parent, id: 'ax-2025-xy001' } });
    await expect(f.query()).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
    f.list.mockRejectedValueOnce(new Error('catalogue offline'));
    await expect(f.query()).rejects.toThrow('catalogue offline');
  });
});

describe('conditional consultation', () => {
  it.each([
    '资料不足时请帮我预约咨询',
    '未查到就帮我预约',
    '如果不明确就帮我预约',
    '查不到就帮我预约',
  ])('preserves absence condition in %s', (text) => {
    expect(consultationIntent(text)).toBe('missing_evidence');
  });
  it.each([
    '我不预约',
    '预约需要准备哪些材料？',
    '查不到也不要预约',
    '预约流程是什么？',
    '如果低于1000元帮我预约',
    '查到保证金低于5万再帮我预约',
    '有空就帮我预约',
    '帮我预约后如何取消？',
    '查询专场信息',
  ])('denies unintended forms for %s', (text) => {
    expect(consultationIntent(text)).toBe('none');
  });
  it('allows only a direct, corresponding scope and hides no standalone query', async () => {
    const tasks = await planFormTasks(propose([a, b, c]), input, signal, 5);
    const conditional = tasks.find((t) => t.taskId === 'C')!;
    expect(conditional).toMatchObject({
      runWhen: { task: 'B', outcomes: ['insufficient_evidence'] },
      dependsOn: ['B', 'A'],
    });
    expect(() => orderedFormTasks({ tasks: [{ ...a, schemaVersion: 2 }] })).toThrow();
    expect(() =>
      orderedFormTasks({
        tasks: [
          ...tasks.slice(0, 2),
          { ...a, taskId: 'D', visibility: 'user', schemaVersion: 2 },
          { ...conditional, dependsOn: ['D', 'B'] },
        ],
      }),
    ).toThrow();
    expect(() =>
      orderedFormTasks({
        tasks: [
          ...tasks.slice(0, 2),
          { ...conditional, runWhen: { task: 'B', outcomes: ['answered'] } },
        ],
      }),
    ).toThrow();
    const cross = await planFormTasks(
      propose(
        [
          a,
          { ...b, dependsOn: [], question: '保证金是多少？' },
          { ...a, taskId: 'D' },
          { ...b, taskId: 'E', dependsOn: ['D'], question: '乙专场佣金是多少？' },
        ].map((t) => ({ ...t, visibility: 'user' })),
      ),
      { ...input, input: '甲专场的保证金是多少？乙专场的佣金是多少？' },
      signal,
      5,
    );
    expect(cross).toMatchObject([{ type: 'clarify' }]);
  });
  it('starts the form only for a confirmed lack of evidence, without copying a model-supplied session', async () => {
    const f = fixture();
    const forms = createMemoryForms(input.runId, input.conversationId);
    const waiting = await f.engine.execute(input, {
      signal,
      forms: forms.runtime,
      emit: async () => {},
    });
    expect(waiting).toHaveProperty('waiting');
    expect(forms.current()?.fields.auctionSessionId).toBe(hit.id);
    expect(forms.current()?.fields.consent).not.toBe(true);
    expect(JSON.stringify(waiting)).not.toContain(hit.hall);
  });
  it('keeps a catalogue failure out of the consultation branch in the serial graph', async () => {
    const f = fixture();
    f.events.mockRejectedValue(new Error('offline'));
    const forms = createMemoryForms(input.runId, input.conversationId);
    const result = await f.engine.execute(input, {
      signal,
      forms: forms.runtime,
      emit: async () => {},
    });
    expect(result).toMatchObject({ answer: expect.stringContaining('暂不可用') });
    expect(forms.current()).toBeFalsy();
    expect(f.retrieve).not.toHaveBeenCalled();
  });
});
