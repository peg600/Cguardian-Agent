import { expect, it } from 'vitest';
import { followUpCatalogue, refineCatalogue, successiveSessions } from './catalogue-context.js';
import { itinerary } from './itinerary.js';
import { continuationRequest } from './continuation.js';
import type { RunInput } from './ports.js';
import type { DomainAnswer } from './protocol.js';
const now = new Date('2026-09-02T08:00:00Z');
it('keeps local constraints when checking the next occurrence', () => {
  const plan = successiveSessions('今天北京上午有书画专场吗？下一场在上海几点开拍？', now, 3)!;
  expect(plan[0]?.arguments).toMatchObject({
    city: '北京',
    dateFrom: '2026-09-02',
    window: { from: 360, until: 720 },
  });
  expect(plan[1]?.arguments).toMatchObject({ city: '上海', dateFrom: null, status: 'upcoming' });
  const first = {
    ...plan[0]!,
    question: '十一点之后开拍的书画',
    arguments: { ...plan[0]!.arguments, window: undefined },
  };
  const second = { ...plan[1]!, question: '下午三点后开拍的古籍' };
  const tasks = refineCatalogue([first, second], first.question + '，' + second.question);
  expect(tasks.map((t) => t.arguments.window?.from)).toEqual([660, 900]);
  expect(
    refineCatalogue(
      [
        { ...second, question: '古籍专场' },
        { ...first, type: 'knowledge' },
      ],
      '古籍专场和下午提货要求',
    )[0]?.arguments.window,
  ).toBeUndefined();
});
it('never drops a new constraint on other works by the same artist', () => {
  const query = (input: string): RunInput => ({
    runId: 'a',
    conversationId: 'b',
    input,
    history: [],
    memory: {
      preferences: {},
      lastResult: {
        kind: 'lots',
        expiresAt: +now + 10000,
        items: [{ eventId: 'event', title: '月夜', artistName: '沈某', itemCode: 110 }],
      },
    },
  });
  expect(followUpCatalogue(query('这位作者还有什么竹石作品？'), now, 2)).toBeUndefined();
  expect(
    followUpCatalogue(query('这位画家还有其他作品吗？再选三幅。'), now, 2)?.[0]?.arguments.lot,
  ).toMatchObject({ limit: 3, artistName: '沈某', excludeItemCodes: [110] });
  expect(continuationRequest('第二幅绘有几匹马？')).toMatchObject({ kind: 'lot', index: 1 });
  expect(continuationRequest('这幅有几只鸟还有规则？')).toBeUndefined();
});
const detail = (title: string, hour: number): DomainAnswer => ({
  taskId: title,
  schemaVersion: 2,
  outcome: 'answered',
  answer: title,
  sources: [],
  data: {
    kind: 'session_list',
    mode: 'detail',
    total: 1,
    sessions: [{ sessionId: title, eventId: 'e', sourceUrl: null, title }],
    timing: {
      city: '上海',
      startsAt: '2026-09-03T0' + hour + ':00:00Z',
      endsAt: '2026-09-03T0' + (hour + 2) + ':00:00Z',
      preview: { startsAt: '2026-09-01T02:00:00Z', endsAt: '2026-09-01T08:00:00Z' },
    },
  },
});
it('distinguishes a shared preview, an overlap, an exact handoff and a break', () => {
  const pair = [detail('a', 1), detail('b', 5)];
  expect(itinerary('预展冲突吗', pair)).toContain('6 小时');
  expect(itinerary('开拍时间冲突吗', pair)).toContain('相隔 2 小时');
  expect(itinerary('时间冲突吗', [detail('a', 1), detail('b', 2)])).toContain('1 小时的时间重叠');
  expect(itinerary('时间冲突吗', [detail('a', 1), detail('b', 3)])).toContain('没有预留转场');
  expect(itinerary('哪天预展', pair)).toBeUndefined();
  expect(itinerary('最早是哪个专场？', pair)).toContain('「a」最早');
  expect(itinerary('地铁下车来得及吗？', pair.slice(0, 1))).toContain('无法确定');
  expect(itinerary('礼拜几？', pair.slice(0, 1))).toContain('星期四');
});

it('checks visiting days against the preview, separately from the auction', () => {
  expect(itinerary('今天还有预展吗？', [detail('a', 4)], +now)).toContain('预展已于9月1日结束');
  expect(itinerary('明日有预展吗？', [detail('a', 4)], +now - 2 * 86400000)).toContain(
    '开放日期内',
  );
  expect(itinerary('是在同一天吗？', [detail('a', 2), detail('b', 3)], +now)).toContain(
    '部分时间重叠',
  );
  expect(itinerary('是在同一天吗？', [detail('a', 2), detail('b', 6)], +now)).toContain(
    '时间不重叠',
  );
});
it('rechecks every referenced session in order, but does not guess a subset', () => {
  const items = ['a', 'b', 'c'].map((title, i) => ({
    eventId: 'e',
    title,
    city: '香港',
    startsAt: '2026-09-04T0' + i + ':00:00Z',
  }));
  const ctx: RunInput = {
    input: '那几场是否同一天？',
    runId: 'r',
    conversationId: 'chat',
    history: [],
    memory: { preferences: {}, lastResult: { kind: 'sessions', expiresAt: +now + 1000, items } },
  };
  expect(followUpCatalogue(ctx, now, 3)?.map((t) => t.arguments.q)).toEqual(['a', 'b', 'c']);
  expect(followUpCatalogue({ ...ctx, input: '这两场同一天吗？' }, now, 3)).toBeUndefined();
  expect(followUpCatalogue(ctx, now, 2)).toBeUndefined();
});
