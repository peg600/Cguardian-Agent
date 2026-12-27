import { expect, it } from 'vitest';
import { formatSchedules, composeAnswer } from './answer-composer.js';
import { compactCatalogue } from './catalogue-memory.js';
import { catalogueLifetime } from './conversation-memory.js';
import type { DomainAnswer } from './protocol.js';

const now = new Date('2026-12-27T08:00:00Z');
function schedule(names: string[], recommend = false): DomainAnswer {
  const eventId = 'demo-autumn';
  const data = {
    kind: 'session_list' as const,
    mode: recommend ? ('recommend' as const) : ('list' as const),
    sessions: names.map((title) => ({
      eventId,
      sessionId: title === '书画' ? 'demo-ink' : 'demo-jade',
      title,
      sourceUrl: null,
    })),
    total: recommend ? null : names.length,
    schedule: {
      eventId,
      eventTitle: '秋拍',
      topic: null,
      remaining: true,
      rows: names.map((title) => ({
        startsAt: now.toISOString(),
        text: title + ' · 进行中\n2026/12/27 16:00\n北京 · A 厅',
      })),
    },
  };
  return {
    schemaVersion: 2,
    taskId: recommend ? 'pick' : 'all',
    outcome: 'answered',
    data,
    answer: formatSchedules([data]),
    sources: [],
  };
}
it('keeps the visible order of a merged schedule while dropping old times, venues and repeated titles', () => {
  const lists = [schedule(['翡翠'], true), schedule(['书画', '翡翠'])];
  const delivered = composeAnswer(lists).answer;
  const input = delivered + '\n\n请携带有效身份证件。';
  const compact = compactCatalogue(input, lists, now, now);
  expect(compact.content).toBe('已返回2个专场。\n\n请携带有效身份证件。');
  expect(compact.lastResult?.items.map((i) => i.title)).toEqual(['书画', '翡翠']);
  expect(JSON.stringify(compact)).not.toMatch(/16:00|A 厅|进行中/u);
  expect(
    compactCatalogue(input, lists, now, new Date(+now + catalogueLifetime)).lastResult,
  ).toBeUndefined();
});
it('never projects a hidden or partially delivered catalogue as the visible result', () => {
  const list = schedule(['书画']);
  expect(compactCatalogue('资料已更新', [list], now, now)).toEqual({ content: '资料已更新' });
  expect(compactCatalogue('没有查到', [null], now, now)).toEqual({ content: '没有查到' });
});
