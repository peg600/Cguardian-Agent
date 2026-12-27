import { describe, it, expect, vi } from 'vitest';
import { fixtureAuctions } from '../../evals/lib/fixtures.js';
import { sampleAutumnCatalogue } from '../db/seeds/sample.js';
import { autumnSample } from '../../../ingestion/src/lots-sample.js';
import type { LotSearch } from '../adapters/lot-search.js';
import { executeLot } from './lot-graph.js';
import type { AgentTask } from './planner.js';
import type { LotRequest } from './lot-schemas.js';

async function fixture() {
  const { event, sessions } = sampleAutumnCatalogue();
  const { rows } = await autumnSample();
  const catalogue = sessions.map((s) => ({
    ...s,
    city: event.city,
    venue: event.venue,
    eventTitle: event.title,
    status: 'ended' as const,
  }));
  const auctions = fixtureAuctions(catalogue);
  const parent = { ...event, sessionCount: catalogue.length, status: 'ended' as const };
  auctions.sessionDetail = async (id) => ({
    data: catalogue.find((s) => s.id === id)!,
    event: parent,
  });
  auctions.listEvents = async () => ({ data: [parent], total: 1, isDemo: false });
  const hits = rows.map(
    ({ eventId, sessionId, itemCode, lotId, artistName, title, sourceUrl, creationYear }, i) => ({
      eventId,
      sessionId,
      itemCode,
      lotId,
      artistName,
      title,
      sourceUrl,
      creationYear,
      recordVersion: String(i + 1).repeat(64),
    }),
  );
  const first = hits[0]!;
  const detail = vi.fn<LotSearch['detail']>(async (value) => {
    const index = hits.findIndex((hit) => hit.lotId === (value as typeof first).lotId);
    return index < 0 ? null : { ...hits[index]!, passages: rows[index]!.passages };
  });
  const search = vi.fn<LotSearch['search']>(async () => [first]);
  const similar = vi.fn<LotSearch['similar']>(async () => hits.slice(1));
  const lots = { search, detail, similar, locate: vi.fn<LotSearch['locate']>() };
  const reserve = vi.fn(async () => true);
  const ref = { lotId: first.lotId, recordVersion: first.recordVersion };
  const task: AgentTask = {
    type: 'auction',
    schemaVersion: 2,
    taskId: 'A',
    question: '云山客《溪山小景》成交价？',
    dependsOn: [],
    arguments: {
      q: null,
      city: null,
      category: null,
      status: null,
      dateFrom: null,
      dateTo: null,
      recommend: false,
    },
  };
  const ask = (
    lot: LotRequest,
    overrides: Partial<AgentTask> = {},
    filters: Partial<AgentTask['arguments']> = {},
  ) =>
    executeLot(
      { lots, auctions },
      { ...task, ...overrides, arguments: { ...task.arguments, ...filters, lot } },
      [],
      {
        signal: new AbortController().signal,
        runtime: { reserve, owner: { kind: 'chat', runId: 'test', taskId: 'A' } },
      },
    );
  return { first, ref, hits, search, detail, ask, similar, reserve, auctions };
}

describe('lot task on the auction runtime', () => {
  const request = { mode: 'detail', title: '溪山小景', artistName: '云山客' } as const;
  it('limits lot searches to remaining sessions of the current event', async () => {
    const { ask, search, auctions, first } = await fixture();
    const events = vi.spyOn(auctions, 'listEvents');
    const sessions = vi
      .spyOn(auctions, 'listSessions')
      .mockResolvedValueOnce({ data: [], total: 0, isDemo: false });
    const result = await ask({ mode: 'list' }, {}, { currentEvent: true, remaining: true });
    expect(events.mock.calls[0]?.[0]).toMatchObject({ status: 'ongoing' });
    expect(sessions.mock.calls[0]?.[0]).toMatchObject({ eventId: first.eventId, activeOnly: true });
    expect(result).toMatchObject({ outcome: 'no_match' });
    expect(search).not.toHaveBeenCalled();
  });
  it('returns original evidence for fish count and provenance independently and preserves negation', async () => {
    const { ask } = await fixture();
    const count = await ask(request, { question: '《溪山小景》画了几条鱼？' });
    const provenance = await ask(request, { question: '《溪山小景》来自谁家属？' });
    expect(count.answer).toContain('绘游鱼四尾');
    expect(count.answer.indexOf('绘游鱼四尾')).toBeLessThan(count.answer.indexOf('上款'));
    expect(count.answer).toContain('不画一笔水');
    expect(provenance.answer).toContain('本幅直接征集自青松客家属');
    expect(provenance.answer.indexOf('本幅直接征集自青松客家属')).toBeLessThan(
      provenance.answer.indexOf('上款'),
    );
    expect(provenance.answer).not.toMatch(/195|年龄记载|九十五岁|原文限定/u);
    expect(provenance.answer).toMatch(/2026\/11\/22/);
    expect(provenance.answer).toContain('已结束');
    expect(provenance.answer).toContain('无法通过该场竞拍');
    const age = await ask(request, { question: '画家几岁时所作？' });
    expect(age.answer).toContain('九十五岁');
    expect(age.answer).toContain('没有明确说明指的是谁');
  });
  it('requires affirmative catalogue evidence before suggesting a subject, even for a longer semantic hint', async () => {
    const { ask, search, detail, hits, reserve } = await fixture();
    search.mockResolvedValueOnce(hits.slice(0, 3));
    detail
      .mockResolvedValueOnce({
        ...hits[0]!,
        passages: [{ kind: 'description', quote: '画中未见飞鹤。' }],
      })
      .mockResolvedValueOnce({ ...hits[1]!, passages: [] })
      .mockResolvedValueOnce({
        ...hits[2]!,
        passages: [{ kind: 'depiction', quote: '松下飞鹤一双' }],
      });
    const result = await ask(
      { mode: 'recommend', semanticText: '描绘飞鹤的绘画作品', limit: 2 },
      { question: '请找以飞鹤为主题的画。' },
    );
    expect(result).toMatchObject({
      outcome: 'answered',
      data: { lots: [{ lotId: hits[2]!.lotId }] },
    });
    expect(result.answer).toContain('松下飞鹤一双');
    expect(result.answer).toContain('往期拍品');
    expect(result.answer).not.toContain(hits[1]!.title);
    expect(result.answer).not.toContain('未见飞鹤');
    expect(reserve.mock.calls.length).toBeLessThanOrEqual(5);
  });
  it('requires all explicit subjects and ignores negated statements', async () => {
    const { ask, detail, first } = await fixture();
    const lot = { mode: 'recommend', semanticText: '花卉与仙鹤' } as const;
    detail.mockResolvedValueOnce({
      ...first,
      passages: [{ kind: 'description', quote: '描绘花卉，未画仙鹤。' }],
    });
    expect(await ask(lot)).toMatchObject({ outcome: 'no_match' });
    detail.mockResolvedValueOnce({
      ...first,
      passages: [
        { kind: 'depiction', quote: '前景是花卉。' },
        { kind: 'description', quote: '一双仙鹤展翅。' },
      ],
    });
    const result = await ask(lot);
    expect(result.answer).toContain('前景是花卉');
    expect(result.answer).toContain('一双仙鹤展翅');
  });
  it('filters by sale date before truncating a recommendation and does not promise an estimate', async () => {
    const { ask, auctions, search, hits } = await fixture();
    const lookup = auctions.sessionDetail;
    const now = Date.now();
    auctions.sessionDetail = async (id, time) => {
      const sale = (await lookup(id, time))!;
      if (id === hits[1]!.sessionId)
        return {
          ...sale,
          data: {
            ...sale.data,
            status: 'upcoming',
            startsAt: new Date(now + 3600000).toISOString(),
            endsAt: new Date(now + 7200000).toISOString(),
          },
        };
      return sale;
    };
    search.mockResolvedValueOnce(hits.slice(0, 2));
    const result = await ask({ mode: 'recommend', limit: 1 }, { question: '我的预算能买哪幅？' });
    expect(result).toMatchObject({ data: { lots: [{ lotId: hits[1]!.lotId }] } });
    expect(result.answer).toContain('即将开始');
    expect(result.answer).toContain('无法按预算筛选');
    expect(result.answer).not.toContain(hits[0]!.title);
  });
  it('declines speculative themes, and rejects a changed catalogue passage', async () => {
    const { ask, detail, first } = await fixture();
    const recommendation = { mode: 'recommend', semanticText: '桂花' } as const;
    const noMatch = await ask(recommendation);
    expect(noMatch).toMatchObject({ outcome: 'no_match', data: { lots: [] } });
    expect(noMatch.answer).not.toContain(first.title);
    detail.mockResolvedValueOnce({
      ...first,
      recordVersion: 'b'.repeat(64),
      passages: [{ kind: 'depiction', quote: '桂花一枝' }],
    });
    await expect(ask(recommendation)).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
  });
  it('does not use ended works as evidence for a current bidding recommendation', async () => {
    const { ask, first } = await fixture();
    const recommend = { mode: 'recommend', artistName: first.artistName } as const;
    expect(await ask(recommend, { question: '目前可以竞拍的作品有哪些？' })).toMatchObject({
      outcome: 'no_match',
      data: { lots: [] },
    });
    expect(await ask(recommend, { visibility: 'internal' })).toMatchObject({
      outcome: 'no_match',
      data: { lots: [] },
    });
  });
  it('distinguishes an ongoing sale from a guarantee that a particular lot is available', async () => {
    const { ask, auctions, first } = await fixture();
    const sale = (await auctions.sessionDetail(first.sessionId, new Date()))!;
    const now = Date.now();
    const active = {
      ...sale.data,
      status: 'ongoing' as const,
      startsAt: new Date(now - 60000).toISOString(),
      endsAt: new Date(now + 60000).toISOString(),
    };
    auctions.sessionDetail = async () => ({ ...sale, data: active });
    const result = await ask(request, { question: '还能出价吗？' });
    expect(result.answer).toContain('进行中');
    expect(result.answer).toContain('单件是否已落槌请以现场为准');
    expect(result.answer).not.toContain('已结束');
  });
  it('shows only the selected lots and keeps result counts internal', async () => {
    const { ask, search, hits, first } = await fixture();
    search.mockImplementationOnce(async (_q, _signal, _sessions, context) => {
      context?.onCount?.(7);
      return hits.slice(0, 2);
    });
    const list = { mode: 'list', limit: 1 } as const;
    const found = await ask(list);
    expect(found).toMatchObject({
      outcome: 'partial',
      data: { total: 7, lots: [{ lotId: first.lotId }] },
    });
    expect(found.answer).toContain('图录号 ' + first.itemCode);
    expect(found.answer).not.toContain('图录号 ' + hits[1]!.itemCode);
    expect(found.answer).not.toMatch(/页|共 7 件|列出第|可继续查询/u);
    search.mockResolvedValueOnce([]);
    expect(await ask(list, {}, { page: 8 })).toMatchObject({
      outcome: 'no_match',
      answer: '没有更多符合条件的拍品。',
    });
    const invalidDetail = await ask(request, {}, { page: 2 });
    expect(invalidDetail.answer).toContain('图录号');
    expect(invalidDetail.answer).not.toContain('页');
  });
  it('paginates list and similar results without broadening artist or admitting a discarded catalogue number', async () => {
    const { ask, search, similar, ref } = await fixture();
    await ask(
      { mode: 'list', artistName: '云山客', semanticText: '游鱼', limit: 2 },
      {},
      { page: 2 },
    );
    expect(search.mock.calls[0]![0]).toMatchObject({
      offset: 2,
      limit: 3,
      artistName: '云山客',
      semanticText: '游鱼',
    });
    await ask(
      {
        ...request,
        mode: 'similar',
        similarArtistName: '云山客',
        similarityText: '写意',
        excludeItemCodes: [8102],
        limit: 2,
      },
      {},
      { page: 3 },
    );
    expect(similar.mock.calls[0]![0]).toEqual(ref);
    expect(similar.mock.calls[0]![1]).toMatchObject({
      artistName: '云山客',
      offset: 4,
      limit: 3,
      similarityText: '写意',
      excludeItemCodes: [8102],
    });
  });
  it('requires verified catalogue ownership, quotes original passages and never invents an amount', async () => {
    const { ask, first, reserve, ref, detail, auctions } = await fixture();
    const found = await ask(request, {}, { eventQuery: '秋拍', category: 'painting' });
    expect(found).toMatchObject({
      outcome: 'answered',
      data: { sessions: [{ sessionId: first.sessionId }], lots: [ref] },
    });
    expect(found.answer).toContain('上款“青松先生”即青松客');
    expect(found.answer).toContain('不画一笔水');
    expect(found.answer).toContain('没有可核对的价格');
    expect(found.answer).toContain(`图录号 ${first.itemCode}`);
    expect(found.answer).not.toContain('auction.example.com');
    expect(found).toMatchObject({ data: { lots: [{ sourceUrl: first.sourceUrl }] } });
    expect(found.answer).toContain('所属专场');
    expect(found.answer).not.toContain('/sessions/');
    expect(detail.mock.calls[0]?.[0]).toEqual(ref);
    expect(reserve).toHaveBeenCalledTimes(5);
    auctions.sessionDetail = async () => null;
    await expect(ask(request)).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
  });
  it('reads a verified choice directly and rejects filters that would identify another item', async () => {
    const { ask, ref, search, detail } = await fixture();
    await expect(ask(request, { selectedLot: ref })).resolves.toMatchObject({
      outcome: 'answered',
    });
    expect(search).not.toHaveBeenCalled();
    expect(detail).toHaveBeenCalledOnce();
    await expect(
      ask({ ...request, artistName: '青松客' }, { selectedLot: ref }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
  });
  it('rejects a result with another item’s source URL', async () => {
    const { ask, hits, first, search } = await fixture();
    search.mockResolvedValueOnce([{ ...first, sourceUrl: hits[1]!.sourceUrl }]);
    await expect(ask(request)).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });
  });
  it('keeps choices separate from sessions and rejects moved or withdrawn records', async () => {
    const { ask, first, ref, hits, search, detail } = await fixture();
    search.mockResolvedValue([
      first,
      { ...hits[1]!, title: first.title, artistName: first.artistName },
    ]);
    const ambiguous = await ask({ ...request, limit: 1 });
    expect(ambiguous).toMatchObject({
      outcome: 'need_clarification',
      data: { ambiguous: true, sessions: [], lots: [ref, { lotId: hits[1]!.lotId }] },
    });
    expect(detail).not.toHaveBeenCalled();
    await expect(ask(request, { selectedLot: ref })).resolves.toMatchObject({
      outcome: 'answered',
    });
    await expect(
      ask(request, { selectedLot: { ...ref, recordVersion: 'f'.repeat(64) } }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
    detail.mockResolvedValueOnce(null);
    await expect(ask(request, { selectedLot: ref })).rejects.toMatchObject({
      code: 'CATALOGUE_CHANGED',
    });
  });
  it('keeps reference attribution separate from a restriction on similar works', async () => {
    const { ask, similar } = await fixture();
    await ask(
      { ...request, mode: 'similar' },
      { question: '有哪些和云山客《溪山小景》相似的作品？' },
    );
    expect(similar.mock.calls[0]![1]).not.toHaveProperty('artistName');
    await ask({ ...request, mode: 'similar' }, { question: '找同一作者的类似作品' });
    expect(similar.mock.calls[1]![1]).toMatchObject({ artistName: '云山客' });
  });
  it('does not broaden an empty scope and only issues a similarity search after location', async () => {
    const { ask, ref, search, similar } = await fixture();
    const miss = await ask(request, {}, { q: '无此专场' });
    expect(miss).toMatchObject({ outcome: 'no_match', data: { lots: [] } });
    expect(search).not.toHaveBeenCalled();
    expect(await ask({ ...request, mode: 'similar' })).toMatchObject({
      outcome: 'answered',
      data: { mode: 'recommend', seedLot: ref },
    });
    expect(similar.mock.calls[0]?.[0]).toEqual(ref);
    search.mockResolvedValueOnce([]);
    await expect(ask(request)).resolves.toMatchObject({ outcome: 'no_match' });
  });
  it('identifies truncated result sets and preserves named session choices', async () => {
    const { ask, hits, search } = await fixture();
    search.mockResolvedValueOnce(hits.slice(0, 3));
    await expect(ask({ mode: 'list', limit: 2 })).resolves.toMatchObject({
      outcome: 'partial',
      data: { mode: 'list', total: 3 },
    });
    const scope = await ask(request, {}, { q: '书画' });
    expect(scope).toMatchObject({ outcome: 'need_clarification', data: { ambiguous: true } });
    expect(search).toHaveBeenCalledTimes(1);
  });
});
