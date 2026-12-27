import { defineTool } from '@auction/agent-runtime';
import {
  auctionEventSchema,
  auctionEventsQuerySchema,
  auctionIdSchema,
  auctionSessionSchema,
  auctionStatusSchema,
  auctionStatusLabels,
  auctionSessionsQuerySchema,
  lotPassageSchema,
  lotQuerySchema,
  lotRefSchema,
  type LotQuery,
  type LotReference,
} from '@auction/contracts';
import { z } from 'zod';
import type { EngineDependencies } from './engine.js';
import { AgentError, bounded, checkAbort } from './errors.js';
import type { AgentTask } from './planner.js';
import type { AgentAnswer, RuntimeOptions, TaskDependencyResult } from './ports.js';
import { onlineRuntime } from './online-runtime.js';
import {
  domainAnswerSchema,
  eventListSchema,
  sessionListSchema,
  sessionOutcome,
  sessionRefSchema,
  taskAnswerSchema,
} from './protocol.js';
import { auctionTime } from '../tools/auctions.js';
import { catalogueHighlights, describeLot, reason, subjectKeywords } from './lot-copy.js';
import { lotRequestSchema, lotSummarySchema, type LotSummary } from './lot-schemas.js';

const detailSchema = lotSummarySchema.safeExtend({ passages: z.array(lotPassageSchema).max(256) });
const querySchema = z.strictObject({
  query: lotQuerySchema,
  sessions: z.array(auctionIdSchema).max(50).optional(),
});
const pageSchema = z.array(lotSummarySchema).max(6);
const candidatesSchema = z.object({
  rows: pageSchema,
  evidence: z
    .array(
      z.object({ lotId: lotRefSchema.shape.lotId, quotes: z.array(z.string().max(400)).max(3) }),
    )
    .max(6),
});
const saleSchema = z.object({
  ref: sessionRefSchema,
  startsAt: auctionSessionSchema.shape.startsAt,
  endsAt: auctionSessionSchema.shape.endsAt,
  status: auctionStatusSchema,
});
const ids = (lot: LotSummary): LotReference => ({
  lotId: lot.lotId,
  recordVersion: lot.recordVersion,
});
const label = (lot: LotSummary) =>
  `图录号 ${lot.itemCode} · ${lot.artistName}《${lot.title}》` +
  (lot.creationYear ? `（${lot.creationYear}年）` : '');
const changed = () =>
  new AgentError('CATALOGUE_CHANGED', '拍品或所属拍场已变更，请重新查询。', true);
function sameLot(a: LotSummary, b: LotSummary) {
  return (
    a.recordVersion === b.recordVersion &&
    a.lotId === b.lotId &&
    a.sessionId === b.sessionId &&
    a.eventId === b.eventId &&
    a.artistName === b.artistName &&
    a.itemCode === b.itemCode &&
    a.title === b.title &&
    a.sourceUrl === b.sourceUrl &&
    a.creationYear === b.creationYear
  );
}

type Services = Pick<EngineDependencies, 'auctions' | 'lots' | 'toolTimeout'>;

// Keep every catalogue operation within the same read-only runtime budget.
// Scope lookup + search + reference expansion + session verification <= five tools.
export async function executeLot(
  deps: Services,
  task: AgentTask,
  dependencies: TaskDependencyResult[],
  options: RuntimeOptions,
): Promise<AgentAnswer> {
  const { lots, auctions } = deps;
  if (!lots) throw new AgentError('LOT_UNAVAILABLE', '拍品检索尚未启用。', true);
  checkAbort(options.signal);
  const args = task.arguments;
  const request = lotRequestSchema.parse(args.lot);
  const timeout = deps.toolTimeout ?? 15000;
  const now = new Date();
  let matchCount: number | undefined;

  // The search tool returns a bounded page of verified candidates. A vector
  // match ranks records for inspection but cannot establish what is depicted.
  const checkPage = async (rows: LotSummary[], hint: string | undefined, signal: AbortSignal) => {
    if (!hint) return { rows, evidence: [] };
    const subjects = subjectKeywords(hint);
    if (!subjects.length) return { rows: [], evidence: [] };
    const checked = await Promise.all(
      pageSchema.parse(rows).map(async (row) => {
        const doc = detailSchema.nullable().parse(await lots.detail(ids(row), signal));
        if (!doc || !sameLot(doc, row)) throw changed();
        return { row, quotes: catalogueHighlights(doc, subjects) };
      }),
    );
    const proven = checked.filter((item) => item.quotes.length);
    return {
      rows: proven.map((item) => item.row),
      evidence: proven.map(({ row, quotes }) => ({ lotId: row.lotId, quotes })),
    };
  };
  const paging = {
    runtime: options,
    onCount(total: number) {
      matchCount = total;
    },
  };
  const runtime = onlineRuntime(
    'auction',
    options,
    { kind: 'chat', runId: 'local', taskId: task.taskId },
    taskAnswerSchema,
    [
      defineTool({
        name: 'search_events',
        roles: ['auction'],
        inputSchema: auctionEventsQuerySchema,
        outputSchema: z.object({
          data: z.array(auctionEventSchema).max(5),
          total: z.int().nonnegative(),
        }),
        execute: (q, c) => bounded(c.signal, timeout, () => auctions.listEvents(q, now)),
      }),
      defineTool({
        name: 'search_sessions',
        roles: ['auction'],
        inputSchema: auctionSessionsQuerySchema,
        outputSchema: z.object({
          data: z.array(auctionSessionSchema).max(50),
          total: z.int().nonnegative(),
        }),
        execute: (q, c) =>
          bounded(c.signal, timeout, () =>
            auctions.listSessions(args.remaining ? { ...q, activeOnly: true } : q, now),
          ),
      }),
      defineTool({
        name: 'search_lots',
        roles: ['auction'],
        inputSchema: querySchema,
        outputSchema: candidatesSchema,
        execute: ({ query, sessions }, c) =>
          bounded(c.signal, timeout, async (s) =>
            checkPage(
              await lots.search(query, s, sessions, paging),
              query.semanticText ?? (request.mode === 'recommend' ? query.text : undefined),
              s,
            ),
          ),
      }),
      defineTool({
        name: 'get_lot_detail',
        roles: ['auction'],
        inputSchema: lotRefSchema,
        outputSchema: detailSchema.nullable(),
        execute: (ref, c) => bounded(c.signal, timeout, (s) => lots.detail(ref, s)),
      }),
      defineTool({
        name: 'find_similar_lots',
        roles: ['auction'],
        inputSchema: querySchema.extend({ ref: lotRefSchema }),
        outputSchema: candidatesSchema,
        execute: ({ ref, query, sessions }, c) =>
          bounded(c.signal, timeout, async (s) =>
            checkPage(
              await lots.similar(ref, query, s, sessions, paging),
              query.similarityText ?? query.text,
              s,
            ),
          ),
      }),
      defineTool({
        name: 'get_session_detail',
        roles: ['auction'],
        inputSchema: pageSchema.min(1),
        outputSchema: z.array(saleSchema).max(6),
        execute: (rows, c) =>
          bounded(c.signal, timeout, async () => {
            const unique = [...new Map(rows.map((l) => [l.sessionId, l])).values()];
            return Promise.all(
              unique.map(async ({ eventId, sessionId }) => {
                const detail = await auctions.sessionDetail(sessionId, now);
                if (
                  !detail ||
                  detail.data.id !== sessionId ||
                  detail.data.eventId !== eventId ||
                  detail.event.id !== eventId ||
                  detail.data.isDemo !== Boolean(lots.sampleOnly) ||
                  detail.event.isDemo !== Boolean(lots.sampleOnly)
                )
                  throw changed();
                const { title, sourceUrl, startsAt, endsAt, status } = detail.data;
                if (Date.parse(endsAt) <= Date.parse(startsAt)) throw changed();
                return {
                  ref: { sessionId, eventId, title, sourceUrl },
                  startsAt,
                  endsAt,
                  status,
                };
              }),
            );
          }),
      }),
    ] as const,
  );
  function result(answer: string, data: z.infer<typeof sessionListSchema>) {
    return domainAnswerSchema.parse({
      schemaVersion: 2,
      taskId: task.taskId,
      outcome: sessionOutcome(data),
      data,
      answer,
      sources: [],
    });
  }
  function none(answer = '在已收录的拍品中没有找到符合条件的记录，请核对作品名、作者或图录号。') {
    return result(answer, { kind: 'session_list', mode: 'list', sessions: [], lots: [], total: 0 });
  }
  let sessionIds: string[] | undefined;
  let eventId = task.selectedEvent;
  for (const dep of dependencies) {
    if (
      !('data' in dep) ||
      dep.data.kind !== 'session_list' ||
      dep.data.ambiguous ||
      !dep.data.sessions.length ||
      (dep.data.total !== null &&
        dep.data.total > (dep.data.lots?.length ?? dep.data.sessions.length))
    )
      return none('请先明确要查找拍品的拍场。');
    const ids = dep.data.sessions.map((s) => s.sessionId);
    sessionIds = sessionIds ? sessionIds.filter((id) => ids.includes(id)) : ids;
  }
  if (args.eventQuery || args.currentEvent) {
    const page = await runtime.call('search_events', {
      page: 1,
      pageSize: 5,
      ...(args.eventQuery && { q: args.eventQuery }),
      ...(args.currentEvent && { status: 'ongoing' as const }),
      ...(args.city && { city: args.city }),
    });
    if (eventId && !page.data.some((event) => event.id === eventId)) throw changed();
    if (!page.total)
      return none(
        args.currentEvent
          ? '当前没有符合条件的进行中拍卖会。'
          : '没有查到指定拍卖会，请核对拍卖会名称。',
      );
    if (!eventId && page.total > 1) {
      const data = eventListSchema.parse({
        kind: 'event_list',
        total: page.total,
        ambiguous: true,
        events: page.data.map(({ id, title, city, startsAt, endsAt, sessionCount, sourceUrl }) => ({
          eventId: id,
          title,
          city,
          startsAt,
          endsAt,
          sessionCount,
          sourceUrl,
        })),
      });
      return domainAnswerSchema.parse({
        schemaVersion: 2,
        taskId: task.taskId,
        outcome: 'need_clarification',
        data,
        sources: [],
        answer: '有多个拍卖会符合条件，请选择要查询的拍卖会。',
      });
    }
    eventId ??= page.data[0]?.id;
    if (!eventId) throw changed();
  }
  const filters = Object.fromEntries(
    ['q', 'city', 'category', 'subject', 'status', 'dateFrom', 'dateTo', 'endedBy'].flatMap(
      (key) => {
        const value = args[key as keyof typeof args];
        return value ? [[key, value]] : [];
      },
    ),
  );
  if (Object.keys(filters).length || task.selectedSession || args.remaining) {
    const page = await runtime.call('search_sessions', {
      page: 1,
      pageSize: 50,
      sort: 'startAsc',
      ...filters,
      ...(eventId && { eventId }),
    });
    if (eventId && page.data.some((s) => s.eventId !== eventId)) throw changed();
    const possible = page.data.filter((s) => !sessionIds || sessionIds.includes(s.id));
    if (task.selectedSession) {
      if (!possible.some((s) => s.id === task.selectedSession)) throw changed();
      sessionIds = [task.selectedSession];
    } else if ((args.q && possible.length > 1) || page.total > page.data.length) {
      if (!possible.length) return none('请缩小拍场范围，再查找拍品。');
      const sessions = possible.slice(0, 5).map((s) => ({
        sessionId: s.id,
        eventId: s.eventId,
        title: s.title,
        sourceUrl: s.sourceUrl,
      }));
      return result('有多个拍场符合条件，请选择查询范围。', {
        kind: 'session_list',
        mode: 'list',
        sessions,
        ambiguous: true,
        total: page.total,
      });
    } else sessionIds = possible.map((s) => s.id);
  }
  if (sessionIds && !sessionIds.length) return none('没有查到相符的拍场，请核对查询条件。');
  const choose = request.mode === 'detail' || request.mode === 'similar';
  if (choose && !request.title && !request.itemCode && !task.selectedLot)
    return none('请提供要查询的作品名或图录号。');
  if (choose && request.semanticText) return none('请用作品名或图录号定位具体拍品。');
  const limit = request.limit ?? 5;
  const page = args.page ?? 1;
  const offset = (page - 1) * limit;
  if (request.mode === 'detail' && page > 1)
    return none('请直接用作品名或图录号查询单件拍品详情。');
  const semanticText = request.semanticText?.trim();
  const query: LotQuery = lotQuerySchema.parse({
    ...(eventId && { eventId }),
    ...(request.artistName && { artistName: request.artistName }),
    ...(request.title && { title: request.title.replace(/^《(.+)》$/u, '$1') }),
    ...(request.itemCode && { itemCode: request.itemCode }),
    ...(request.creationYear && { creationYear: request.creationYear }),
    ...(request.text && { text: request.text }),
    ...(semanticText && { semanticText }),
    ...(!choose && { offset }),
    ...(request.mode !== 'similar' &&
      request.excludeItemCodes?.length && { excludeItemCodes: request.excludeItemCodes }),
    // Keep a bounded candidate window before checking subject and availability.
    limit: choose || (page === 1 && request.mode === 'recommend') ? 6 : limit + 1,
  });
  const scope = sessionIds ? { sessions: sessionIds } : {};
  let detail: z.infer<typeof detailSchema> | undefined;
  let matches: LotSummary[];
  let evidence: z.infer<typeof candidatesSchema>['evidence'] = [];
  let seedLot: LotReference | undefined;
  let mode: 'list' | 'recommend' | 'detail' = request.mode === 'recommend' ? 'recommend' : 'list';
  if (task.selectedLot) {
    if (!choose) throw changed();
    const ref = task.selectedLot;
    const selected = await runtime.call('get_lot_detail', ref);
    if (
      !selected ||
      selected.lotId !== ref.lotId ||
      selected.recordVersion !== ref.recordVersion ||
      (sessionIds && !sessionIds.includes(selected.sessionId)) ||
      (eventId && selected.eventId !== eventId) ||
      (query.artistName && selected.artistName !== query.artistName) ||
      (query.itemCode && selected.itemCode !== query.itemCode) ||
      (query.title && selected.title !== query.title) ||
      (query.creationYear && selected.creationYear !== query.creationYear) ||
      query.excludeItemCodes?.includes(selected.itemCode) ||
      (query.text &&
        ![selected.title, selected.artistName, ...selected.passages.map((p) => p.quote)].some(
          (line) => line.includes(query.text!),
        ))
    )
      throw changed();
    const { passages, ...summary } = selected;
    matches = [summary];
    if (request.mode === 'detail') detail = { ...summary, passages };
  } else {
    ({ rows: matches, evidence } = await runtime.call('search_lots', { query, ...scope }));
  }
  if (choose && matches.length > 1) {
    const candidates = matches.slice(0, 5);
    return result(['找到多件匹配拍品，请选择要查询的一件。', ...candidates.map(label)].join('\n'), {
      kind: 'session_list',
      mode: 'list',
      sessions: [],
      lots: candidates,
      ambiguous: true,
      total: matchCount ?? matches.length,
    });
  }
  if (!matches.length && semanticText)
    return none(
      '暂时没有找到图录中明确记载这一题材的拍品。您也可以提供作品名或作者，我再帮您核对。',
    );
  if (!matches.length) return !choose && page > 1 ? none('没有更多符合条件的拍品。') : none();
  if (choose) {
    const lot = matches[0]!;
    const ref = ids(lot);
    if (request.mode === 'similar') {
      seedLot = ref;
      // An artist attached to the reference title disambiguates that work.
      // Require a separate constraint for the *results*, including "same artist".
      const sameArtist =
        /(?:同一?|这位|该|这名)(?:作者|画家|艺术家)|同为.{1,15}(?:所作|作品)|(?:他|她)的(?:其他|别的)/u.test(
          task.question,
        );
      const targetArtist = request.similarArtistName ?? (sameArtist ? lot.artistName : undefined);
      matchCount = undefined;
      ({ rows: matches, evidence } = await runtime.call('find_similar_lots', {
        ref,
        query: {
          limit: limit + 1,
          offset,
          ...(eventId && { eventId }),
          ...(targetArtist && { artistName: targetArtist }),
          ...(request.creationYear && { creationYear: request.creationYear }),
          ...(request.text && { text: request.text }),
          ...(request.similarityText && { similarityText: request.similarityText }),
          ...(request.excludeItemCodes?.length && { excludeItemCodes: request.excludeItemCodes }),
        },
        ...scope,
      }));
      if (!matches.length) return none('目前未找到有图录依据、且符合条件的其他作品。');
      mode = 'recommend';
    } else {
      const doc = detail ?? (await runtime.call('get_lot_detail', ref));
      if (!doc || !sameLot(doc, lot)) throw changed();
      detail = doc;
      mode = 'detail';
    }
  }
  const candidates = matches;
  const sales = await runtime.call('get_session_detail', candidates);
  const bySession = new Map(sales.map((sale) => [sale.ref.sessionId, sale]));
  // Internal recommendation candidates are used by the eligibility check.
  // Historical records may be shown for appreciation but not offered for bidding.
  const requireOpen =
    mode !== 'detail' &&
    (args.remaining ||
      (task.visibility === 'internal' && mode === 'recommend') ||
      /(?:现在|目前|还|正在|即将|近期|接下来).{0,6}(?:能拍|可拍|可供竞|在拍|参拍|竞拍|出价|开拍)|未结束|没结束/u.test(
        task.question,
      ));
  const available = candidates.filter((lot) => bySession.get(lot.sessionId)?.status !== 'ended');
  const current =
    requireOpen || (mode === 'recommend' && available.length > 0 && args.status !== 'ended');
  const eligible = current ? available : candidates;
  const rows = eligible.slice(0, limit);
  if (!rows.length) return none('暂时没有找到仍可参拍的作品，匹配的专场都已结束。');
  const sessions = sales
    .filter((s) => rows.some((lot) => lot.sessionId === s.ref.sessionId))
    .map((s) => s.ref);
  const total =
    mode === 'recommend'
      ? null
      : mode === 'detail'
        ? 1
        : semanticText || requireOpen
          ? eligible.length
          : (matchCount ?? offset + matches.length);
  const historical = sessions.every((s) => bySession.get(s.sessionId)?.status === 'ended');
  const context: string[] = [];
  if (!detail && historical) context.push('以下为往期拍品，原专场已结束，可供您查阅参考。');
  if (!detail && /预算|以内|估价|起拍价|成交价|多少钱/u.test(task.question))
    context.push('现有图录没有可核对的价格，暂时无法按预算筛选。');
  const entries = rows.map((lot) => {
    const sale = bySession.get(lot.sessionId);
    if (!sale || sale.ref.eventId !== lot.eventId) throw changed();
    const quotes = evidence.find((item) => item.lotId === lot.lotId)?.quotes;
    const status = historical && !detail ? '' : auctionStatusLabels[sale.status];
    const bidding =
      sale.status === 'ended' && status
        ? '，已无法通过该场竞拍。'
        : sale.status === 'ongoing'
          ? '，单件是否已落槌请以现场为准。'
          : '。';
    return [
      label(lot),
      ...(detail ? [describeLot(detail, task.question)] : quotes ? [reason(quotes)] : []),
      '所属专场「' + sale.ref.title + '」' + status + bidding,
      '北京时间 ' + auctionTime(sale.startsAt, sale.endsAt),
      ...(new URL(lot.sourceUrl).hostname === 'auction.example.com'
        ? []
        : ['图录来源 · ' + lot.sourceUrl]),
    ].join('\n');
  });
  const answer = [...context, ...entries].filter(Boolean).join('\n\n');
  return result(answer, {
    kind: 'session_list',
    mode,
    total,
    sessions,
    lots: rows,
    ...(detail && { hasPassages: detail.passages.length > 0 }),
    ...(seedLot && { seedLot }),
  });
}
