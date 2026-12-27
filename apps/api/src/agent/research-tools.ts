import {
  answerSourceSchema,
  auctionEventSchema,
  auctionSessionSchema,
  type AuctionEvent,
  type AuctionSession,
  type AnswerSource,
} from '@auction/contracts';
import { z } from 'zod';
import type { EngineDependencies } from './engine.js';
import { lotSummarySchema, type LotSummary } from './lot-schemas.js';
import { sessionRefSchema, type SessionRef } from './protocol.js';
import { auctionPlace, auctionTitle } from '../tools/auctions.js';
import { meteredTool, perTaskToolLimit } from './online-runtime.js';
import type { RuntimeOptions } from './ports.js';
import { AgentError, bounded, checkAbort } from './errors.js';
import type { Fact, Goal } from './research-contract.js';

export const guidePageSize = 10;
export type ResearchServices = Pick<
  EngineDependencies,
  'auctions' | 'model' | 'lots' | 'guides' | 'retriever' | 'toolTimeout'
>;
export type Candidate = {
  fact: Fact;
  event?: AuctionEvent;
  session?: SessionRef;
  lot?: LotSummary;
  source?: AnswerSource;
  lotScope?: string;
};

const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'long',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function interval(start: string, end: string) {
  const minutes = (Date.parse(end) - Date.parse(start)) / 60000;
  const duration =
    minutes % 60 === 0
      ? minutes / 60 + '小时'
      : Math.floor(minutes / 60) + '小时' + (minutes % 60) + '分钟';
  return (
    date.format(new Date(start)) + ' 至 ' + date.format(new Date(end)) + '（' + duration + '）'
  );
}
const statuses = { upcoming: '即将开始', ongoing: '进行中', ended: '已结束' };
function eventFields(e: AuctionEvent) {
  return {
    城市: e.city,
    地点: auctionPlace(e.venue, e.isDemo),
    地址: e.address,
    拍卖会日程: interval(e.startsAt, e.endsAt),
    ...(e.previewStartsAt && e.previewEndsAt
      ? { 拍卖会预展: interval(e.previewStartsAt, e.previewEndsAt) }
      : {}),
  };
}
function sessionCandidate(s: AuctionSession): Candidate {
  const session = sessionRefSchema.parse({
    sessionId: s.id,
    eventId: s.eventId,
    title: s.title,
    sourceUrl: s.sourceUrl,
  });
  return {
    session,
    fact: {
      kind: 'session',
      title: auctionTitle(s),
      timing: { start: s.startsAt, end: s.endsAt },
      fields: {
        拍卖会: auctionTitle({ title: s.eventTitle, isDemo: s.isDemo }),
        城市: s.city,
        地点: auctionPlace(s.venue, s.isDemo),
        厅: s.hall ? auctionPlace(s.hall, s.isDemo) : '未列出',
        专场拍卖: interval(s.startsAt, s.endsAt),
        状态: statuses[s.status],
        ...(s.subjects.length && { 题材: s.subjects.join('、') }),
        ...(s.lotCount !== null && { 收录件数: String(s.lotCount) }),
      },
    },
  };
}
function policyFact(source: AnswerSource, session?: SessionRef, lot?: LotSummary): Candidate {
  return {
    source,
    ...(session && { session }),
    ...(lot && { lotScope: lot.lotId }),
    fact: {
      kind: 'guide',
      title: source.title,
      sourceId: source.id,
      fields: {
        适用: lot
          ? '仅图录号 ' + lot.itemCode + '《' + lot.title + '》'
          : session
            ? auctionTitle({ title: session.title, isDemo: session.sessionId.startsWith('demo-') })
            : '通用指南',
        资料: source.excerpt,
        ...(source.originalText && { 原文: source.originalText.slice(0, 2000) }),
      },
    },
  };
}

export function researchTools(
  deps: ResearchServices,
  goal: Goal,
  options: RuntimeOptions,
  scopes: SessionRef[],
  references: LotSummary[],
) {
  const { tool, filters } = goal;
  const { city, titleContains, artistName, itemCode, channel, role } = filters;
  const audience = { ...(role && { role }), ...(channel && { channel }) };
  const now = new Date();
  let calls = 0;
  const budget: RuntimeOptions = {
    ...options,
    runtime: {
      owner: options.runtime?.owner ?? { kind: 'planning', runId: 'local' },
      reserve: async (kind) => {
        if (kind === 'tool' && ++calls > perTaskToolLimit) return false;
        return options.runtime?.reserve(kind) ?? true;
      },
    },
  };
  const call = <T>(
    name: Parameters<typeof meteredTool>[1],
    fn: (signal: AbortSignal) => Promise<T>,
    limit = 15000,
  ) =>
    meteredTool(budget, name, options.signal, (s) =>
      bounded(s, Math.min(limit, deps.toolTimeout ?? 15000), fn),
    );
  let eventPage: Promise<AuctionEvent[]> | undefined;
  const events = (limit?: number) =>
    (eventPage ??= call(
      'search_events',
      async () => {
        const result = await deps.auctions.listEvents(
          {
            page: 1,
            pageSize: 40,
            ...(city && { city }),
            ...(tool === 'events' && { activeOnly: filters.activeOnly ?? true }),
            ...(tool === 'events' && titleContains && { q: titleContains }),
          },
          now,
        );
        return z.array(auctionEventSchema).max(40).parse(result.data);
      },
      limit,
    ));
  async function search(): Promise<Candidate[]> {
    checkAbort(options.signal);
    switch (tool) {
      case 'events':
        return (await events())
          .filter((e) => !titleContains || e.title.includes(titleContains))
          .map((e) => ({
            event: e,
            fact: {
              kind: 'event',
              title: auctionTitle(e),
              fields: {
                ...eventFields(e),
                状态: statuses[e.status],
                专场数量: String(e.sessionCount),
              },
            },
          }));
      case 'sessions': {
        const parents = filters.currentEvent
          ? new Set((await events()).filter((e) => e.status === 'ongoing').map((e) => e.id))
          : undefined;
        if (parents && !parents.size) return [];
        return call('search_sessions', async () => {
          const result = await deps.auctions.listSessions(
            {
              page: 1,
              pageSize: 40,
              sort: 'startAsc',
              ...(city && { city }),
              ...(titleContains && { q: titleContains }),
              ...(filters.activeOnly && { activeOnly: true }),
            },
            now,
          );
          return z
            .array(auctionSessionSchema)
            .max(40)
            .parse(result.data)
            .filter(
              (s) =>
                (!parents || parents.has(s.eventId)) &&
                (!titleContains || s.title.includes(titleContains)),
            )
            .map(sessionCandidate);
        });
      }
      case 'lots':
        return call('lot_search', async (signal) => {
          if (!deps.lots) throw new AgentError('AGENT_CONFIG', '图录服务未配置。');
          const rows = z
            .array(lotSummarySchema)
            .max(20)
            .parse(
              await deps.lots.search(
                {
                  ...(artistName && { artistName }),
                  ...(itemCode && { itemCode }),
                  ...(titleContains && { text: titleContains }),
                  limit: 20,
                  exclude: [],
                },
                signal,
              ),
            );
          return rows
            .filter((r) => !titleContains || r.title.includes(titleContains))
            .map((lot) => ({
              lot,
              fact: {
                kind: 'lot',
                title: lot.title,
                fields: {
                  作者: lot.artistName,
                  图录号: String(lot.itemCode),
                  ...(lot.creationYear && { 创作年份: String(lot.creationYear) }),
                },
              },
            }));
        });
      case 'guides': {
        // Bound queries never fall back to a general policy or an adjacent sale.
        const targets = scopes.length ? scopes : [undefined];
        const groups = await Promise.all(
          targets.map((session) =>
            call('search_policies', async (signal) => {
              const scope = session && {
                kind: 'session' as const,
                eventId: session.eventId,
                sessionId: session.sessionId,
              };
              const lotIds = references
                .filter((l) => l.sessionId === session?.sessionId)
                .map((l) => l.lotId);
              const hits = await deps.retriever.retrieve(
                targets.length > 1 ? '' : goal.objective,
                signal,
                scope,
                { ...audience, ...(lotIds.length && { lotIds }) },
                budget,
              );
              return hits.slice(0, guidePageSize).flatMap((hit) => {
                const id = hit.scope?.kind === 'session' ? hit.scope.lotId : undefined;
                const lot = id
                  ? references.find((l) => l.sessionId === session?.sessionId && l.lotId === id)
                  : undefined;
                return id && !lot ? [] : [policyFact(answerSourceSchema.parse(hit), session, lot)];
              });
            }),
          ),
        );
        return groups.flat();
      }
      case 'clarify':
        return [];
    }
  }
  // Candidate positions are the only handles the worker can request. Public IDs
  // and immutable record versions are always resolved here.
  async function expand(
    rows: Candidate[],
    indexes: number[],
    limit?: number,
  ): Promise<Candidate[]> {
    if (tool === 'guides' && !scopes.length && deps.guides) {
      const all = await call('fast_retrieval', (signal) => deps.guides!(signal, audience), limit);
      const seen = new Set(rows.map((r) => r.source?.id));
      return [...rows, ...all.filter((s) => !seen.has(s.id)).map((s) => policyFact(s))];
    }
    const selected = new Set(indexes);
    if (tool === 'sessions') {
      const byId = new Map((await events(limit)).map((e) => [e.id, e]));
      return rows.map((row, i) => {
        const e = row.session && byId.get(row.session.eventId);
        return !e || !selected.has(i + 1)
          ? row
          : { ...row, fact: { ...row.fact, fields: { ...row.fact.fields, ...eventFields(e) } } };
      });
    }
    if (tool !== 'lots') return rows;
    return call(
      'get_lot_detail',
      async (signal) =>
        Promise.all(
          rows.map(async (row, i) => {
            const ref = row.lot;
            if (!ref || !selected.has(i + 1)) return row;
            const doc = await deps.lots!.detail(
              { lotId: ref.lotId, recordVersion: ref.recordVersion },
              signal,
            );
            if (
              !doc ||
              doc.recordVersion !== ref.recordVersion ||
              doc.lotId !== ref.lotId ||
              doc.sessionId !== ref.sessionId
            )
              throw new AgentError('CATALOGUE_CHANGED', '图录版本已更新，请重新查询。', true);
            const passages = doc.passages.map((p) => p.quote).join('\n');
            return {
              ...row,
              fact: {
                ...row.fact,
                fields: { ...row.fact.fields, 图录记载: passages.slice(0, 2200) || '未收录正文' },
              },
            };
          }),
        ),
      limit,
    );
  }
  async function linkLots(rows: Candidate[]) {
    const sessions = new Map<string, Promise<AuctionSession>>();
    return call('get_session_detail', async (signal) =>
      Promise.all(
        rows.map(async (row) => {
          const lot = row.lot!;
          if (!sessions.has(lot.sessionId))
            sessions.set(
              lot.sessionId,
              (async () => {
                const result = await deps.auctions.sessionDetail(lot.sessionId, now);
                checkAbort(signal);
                const s = auctionSessionSchema.parse(result?.data);
                if (
                  s.id !== lot.sessionId ||
                  s.eventId !== lot.eventId ||
                  s.eventId !== result?.event.id ||
                  s.isDemo !== Boolean(deps.lots?.sampleOnly)
                )
                  throw new AgentError('CATALOGUE_CHANGED', '拍品归属已变化。', true);
                return s;
              })(),
            );
          const s = await sessions.get(lot.sessionId)!;
          const info = sessionCandidate(s);
          return {
            ...row,
            session: info.session!,
            fact: {
              ...row.fact,
              fields: {
                ...row.fact.fields,
                拍卖会: info.fact.fields.拍卖会!,
                所属专场: info.fact.title,
                拍卖时间: info.fact.fields.专场拍卖!,
                专场状态: statuses[s.status],
                城市: s.city,
                厅: info.fact.fields.厅!,
              },
            },
          };
        }),
      ),
    );
  }
  return { search, expand, linkLots };
}
