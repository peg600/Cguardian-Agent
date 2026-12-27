import { expect, it } from 'vitest';
import { composeAnswer, mergedSessionAt } from './answer-composer.js';
import type { DomainAnswer } from './protocol.js';

function schedule(ids: string[], recommend = false, eventId = 'demo-autumn'): DomainAnswer {
  return {
    taskId: recommend ? 'pick' : 'list',
    schemaVersion: 2,
    outcome: 'answered',
    answer: '单独查询的结果',
    sources: [],
    data: {
      kind: 'session_list',
      mode: recommend ? 'recommend' : 'list',
      sessions: ids.map((id) => ({ eventId, sessionId: 'demo-' + id, title: id, sourceUrl: null })),
      total: recommend ? null : ids.length,
      schedule: {
        eventId,
        eventTitle: eventId === 'demo-autumn' ? '秋拍' : '冬拍',
        topic: null,
        remaining: true,
        rows: ids.map((id) => ({
          startsAt: '2026-12-28T10:00:00+08:00',
          text: id + ' · 即将开始',
        })),
      },
    },
  };
}

it('keeps one stable index across tied starts, worker order and overlapping recommendations', () => {
  const a = schedule(['a', 'b']);
  const b = schedule(['b', 'c'], true);
  const { answer } = composeAnswer([b, a]);
  expect(answer).toBe(composeAnswer([a, b]).answer);
  expect(answer).toBe(
    '秋拍 · 专场安排（北京时间）\n\n1. a · 即将开始\n\n2. 推荐｜b · 即将开始\n\n3. 推荐｜c · 即将开始',
  );
  expect(mergedSessionAt([a, b], answer, 1)?.sessionId).toBe('demo-b');
  expect(mergedSessionAt([a, b], answer.slice(0, -1), 1)).toBeUndefined();
  expect(mergedSessionAt([a, b], answer, 3)).toBeUndefined();
});

it('does not resolve an ordinal against two events or a mixed response', () => {
  const a = schedule(['a']);
  const b = schedule(['b'], true, 'demo-winter');
  const { answer } = composeAnswer([a, b]);
  expect(answer).toContain('秋拍');
  expect(answer).toContain('冬拍');
  expect(mergedSessionAt([a, b], answer, 0)).toBeUndefined();
  expect(
    mergedSessionAt([a, { answer: '其他说明', sources: [] }], composeAnswer([a]).answer, 0),
  ).toBeUndefined();
});
