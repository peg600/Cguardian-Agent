import { expect, it, vi } from 'vitest';
import { customerResponse, scheduleFacts, type ResponseDraft } from './customer-response.js';
import { mergedSessionAt } from './answer-composer.js';
import { compactCatalogue } from './catalogue-memory.js';
import type { DomainAnswer } from './protocol.js';
import type { StructuredModel } from '../adapters/deepseek.js';

const question = '北京的这场还有哪些没结束的拍场，有中国书画的吗';
const signal = new AbortController().signal;
const followUp = '需要我再帮您看看这场的拍品吗？';
const good = {
  paragraphs: ['有的，{{overview}}。', '{{part1}}', '{{match}}。', followUp],
  covered: [1, 2],
};
function example(filtered: boolean): DomainAnswer {
  const names = ['玉色流光', '墨韵清赏'];
  const rows = names.slice(filtered ? 1 : 0);
  const eventId = 'demo-autumn';
  return {
    taskId: filtered ? 'paintings' : 'all',
    schemaVersion: 2,
    outcome: 'answered',
    answer: rows.join('、'),
    sources: [],
    data: {
      kind: 'session_list',
      mode: 'list',
      total: rows.length,
      sessions: rows.map((title) => ({
        title,
        sourceUrl: null,
        eventId,
        sessionId: title === names[0] ? 'demo-jade' : 'demo-ink',
      })),
      schedule: {
        eventId: filtered ? null : eventId,
        eventTitle: filtered ? null : '嘉德秋季雅集',
        remaining: true,
        topic: filtered ? '中国书画' : null,
        rows: rows.map((title) => ({
          title,
          text: title + ' · 即将开始',
          city: '北京',
          hall: 'A 厅',
          startsAt: title === names[0] ? '2026-12-27T02:00:00Z' : '2026-12-28T02:00:00Z',
        })),
      },
    },
  };
}

const draft: ResponseDraft = { question, results: [example(true), example(false)] };
function model(reply: unknown): StructuredModel {
  return {
    async generate(_name, schema) {
      return schema.parse(reply);
    },
  };
}

it('answers both parts around one verified list, including across scoped and city queries', async () => {
  const provider = model(good);
  const spy = vi.spyOn(provider, 'generate');
  const { answer } = await customerResponse(provider, draft, { signal });
  expect(spy).toHaveBeenCalledOnce();
  expect(spy.mock.calls[0]![0]).toBe('customer_response');
  expect(JSON.stringify(spy.mock.calls[0]![3])).not.toMatch(/demo-ink|demo-jade|demo-autumn/u);
  expect(answer).toContain('有的，嘉德秋季雅集还有 2 个专场尚未结束，其中有 1 个中国书画专场');
  expect(answer.match(/^1\./gmu)).toHaveLength(1);
  expect(answer).toMatch(/中国书画专场是第 2 场「墨韵清赏」.*10:00.*A 厅/u);
  expect(answer.endsWith(followUp)).toBe(true);
  expect(mergedSessionAt([...draft.results].reverse(), answer, 1)?.sessionId).toBe('demo-ink');
  expect(mergedSessionAt(draft.results, '1. 其他活动\n\n' + answer, 1)).toBeUndefined();
  expect(
    mergedSessionAt(draft.results, answer.replace('2. 墨韵清赏', '2. 其他活动'), 1),
  ).toBeUndefined();
  const compact = compactCatalogue(answer, draft.results, new Date(), new Date());
  expect(compact.lastResult?.items.map((item) => item.sessionId)).toEqual([
    'demo-jade',
    'demo-ink',
  ]);
  expect(compact.content).toContain('已返回2个专场');
});
it('avoids a second schedule heading and repeating the category after the title', async () => {
  const filtered = example(true);
  if (filtered.data.kind !== 'session_list') throw Error('fixture');
  filtered.data.schedule!.rows[0]!.title = '墨韵清赏——中国书画';
  const { answer } = await customerResponse(
    model({
      ...good,
      paragraphs: ['有的，{{overview}}。尚未结束的专场安排如下：', ...good.paragraphs.slice(1)],
    }),
    { question, results: [example(false), filtered] },
    { signal },
  );
  expect(answer).toContain('有的，嘉德秋季雅集还有');
  expect(answer.match(/专场安排/gu)).toHaveLength(1);
  expect(answer).toContain('第 2 场「墨韵清赏」');
  expect(answer).toContain('在 A 厅开拍');
});

it('does not present a partial result as the complete inventory', () => {
  const page = example(false);
  if (page.data.kind !== 'session_list') throw Error('fixture');
  page.data.total = 12;
  expect(scheduleFacts([page, example(true)]).overview).toBeUndefined();
});
it.each([
  '保证金可以免交，您已成功报名。',
  '该拍场已改到 B 厅。',
  '方便留下您的联系方式吗？',
  '请转账到客服账号。',
  '已为您提交咨询预约。',
  '请支付三万元。',
  '{{fake}}',
  '访问 https://example.com',
  '时间改为10:30',
  null,
])('rejects untrusted text and preserves the original answer and sources (%o)', async (patch) => {
  const base = { answer: '请以图录为准。', sources: [], feedback: 'no_evidence' as const };
  const answer = await customerResponse(
    model({ paragraphs: ['{{part1}}', patch], covered: [1] }),
    { question, results: [base] },
    { signal },
  );
  expect(answer).toEqual(base);
});
it('keeps verified highlights on failure or budget exhaustion and honors cancellation', async () => {
  const generate = vi.fn(async () => {
    throw Error('offline');
  });
  const fallback = await customerResponse({ generate }, draft, { signal });
  expect(fallback.answer).toContain('第 2 场「墨韵清赏」');
  expect(generate).toHaveBeenCalledOnce();
  expect(
    await customerResponse({ generate }, draft, { signal, responseDeadlineAt: Date.now() + 70 }),
  ).toEqual(fallback);
  expect(generate).toHaveBeenCalledOnce();
  await expect(
    customerResponse({ generate }, draft, { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
});
it('sends the question and bounded visible text, not source metadata or unredacted contacts', async () => {
  const provider = model({ paragraphs: ['{{part1}}', '还有其他问题吗？'], covered: [1] });
  const spy = vi.spyOn(provider, 'generate');
  const reserve = vi.fn(async () => true);
  const input = {
    question: 'ask@example.com 咨询材料',
    results: [{ answer: 'reply@example.com ' + '材料'.repeat(700), sources: [] }],
  };
  const result = await customerResponse(provider, input, {
    signal,
    runtime: { owner: { kind: 'planning', runId: 'example' }, reserve },
  });
  expect(reserve).toHaveBeenCalledWith('model');
  expect(result.answer.endsWith('还有其他问题吗？')).toBe(true);
  const body = JSON.stringify(spy.mock.calls[0]![3]);
  expect(body).not.toContain('@example.com');
  expect(body.length).toBeLessThan(1000);
});

it('allows reordering only when every task and verified block occurs once', async () => {
  const two = {
    question: '流程和费用',
    results: [
      { answer: '办理步骤', sources: [] },
      { answer: '费用标准', sources: [] },
    ],
  };
  const reply = async (paragraphs: string[], covered = [2, 1]) =>
    (await customerResponse(model({ paragraphs, covered }), two, { signal })).answer;
  const valid = ['{{part2}}', '{{part1}}'];
  expect(await reply(valid)).toBe('费用标准\n\n办理步骤');
  for (const paragraphs of [
    valid.slice(0, 1),
    [...valid, '{{part1}}'],
    [...valid, '{{part3}}'],
    [...valid, '请先转账好吗？'],
  ])
    expect(await reply(paragraphs)).toBe('办理步骤\n\n费用标准');
  expect(await reply(valid, [1, 2, 2])).toBe('办理步骤\n\n费用标准');
  expect(await reply(valid, [1])).toBe('办理步骤\n\n费用标准');
});
