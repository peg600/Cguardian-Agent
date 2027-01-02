import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  referenceDigest,
  lotFingerprint,
  lotQuerySchema,
  lotRefSchema,
  lotRowSchema,
  type AuctionEvent,
  type AuctionSession,
} from '@auction/contracts';
import type { LotSearch } from '../adapters/lot-search.js';
import { appliesTo, type KnowledgeRetriever } from '../adapters/ragflow.js';
import { guideSamples } from './guides.js';
import { createDemoCatalogue } from '../db/seeds/catalog.js';
import { sampleAutumnCatalogue } from '../db/seeds/sample.js';
import { fixtureAuctions } from './memory.js';

function resource(file: string) {
  return JSON.parse(
    readFileSync(new URL('../../../../' + file, import.meta.url), 'utf8'),
  ) as unknown;
}

// The same synthetic records exercise the ingestion, retrieval and display contracts.
// Do not query an external index or turn relevance scores into authorship facts.
const documents = z
  .array(lotRowSchema)
  .parse(resource('examples/catalogue/lots.json'))
  .map((row) => ({
    ...row,
    recordVersion: lotFingerprint(row, undefined, (text) =>
      createHash('sha256').update(text).digest('hex'),
    ).recordVersion,
    creationYear: row.creationYear,
  }));

function search(input: unknown, sessions?: readonly string[]) {
  const q = lotQuerySchema.parse(input);
  if (q.semanticText) return []; // The demo has no embedding service.
  return documents
    .filter(
      (d) =>
        (!sessions || sessions.includes(d.sessionId)) &&
        (!q.eventId || d.eventId === q.eventId) &&
        (!q.sessionId || d.sessionId === q.sessionId) &&
        (!q.itemCode || d.itemCode === q.itemCode) &&
        (!q.artistName || d.artistName === q.artistName) &&
        (!q.title || d.title === q.title) &&
        (!q.creationYear || d.creationYear === q.creationYear) &&
        (!q.text ||
          d.passages.some((p) => p.quote.includes(q.text!)) ||
          d.title.includes(q.text) ||
          d.artistName.includes(q.text)) &&
        !q.exclude.includes(d.lotId) &&
        !q.excludeItemCodes?.includes(d.itemCode),
    )
    .slice(q.offset ?? 0, (q.offset ?? 0) + q.limit)
    .map((d) => ({
      title: d.title,
      artistName: d.artistName,
      eventId: d.eventId,
      sessionId: d.sessionId,
      itemCode: d.itemCode,
      lotId: d.lotId,
      recordVersion: d.recordVersion,
      creationYear: d.creationYear,
      sourceUrl: d.sourceUrl,
    }));
}
export const localLots: LotSearch = {
  async search(value, _signal, sessions) {
    return search(value, sessions);
  },
  async locate(value) {
    const rows = search(value);
    return rows.length === 1
      ? { outcome: 'selected', lot: rows[0]! }
      : { outcome: rows.length ? 'ambiguous' : 'no_match', matches: rows };
  },
  async detail(value) {
    const ref = lotRefSchema.parse(value);
    return (
      documents.find((d) => d.lotId === ref.lotId && d.recordVersion === ref.recordVersion) ?? null
    );
  },
  // Without an embedding service the local profile does not promise semantic ranking.
  async similar() {
    return [];
  },
};

export function localCatalogue() {
  const { events, sessions } = createDemoCatalogue(new Date());
  const imported = sampleAutumnCatalogue();
  const allSessions = [...sessions, ...imported.sessions];
  const status = (row: { startsAt: string; endsAt: string }) =>
    Date.parse(row.startsAt) > Date.now()
      ? ('upcoming' as const)
      : Date.parse(row.endsAt) <= Date.now()
        ? ('ended' as const)
        : ('ongoing' as const);
  const parents: AuctionEvent[] = [...events, imported.event].map((e) => ({
    ...e,
    status: status(e),
    sessionCount: allSessions.filter((s) => s.eventId === e.id).length,
  }));
  const rows: AuctionSession[] = allSessions.map((row) => {
    const owner = parents.find((e) => e.id === row.eventId)!;
    return {
      ...row,
      eventTitle: owner.title,
      city: owner.city,
      venue: owner.venue,
      status: status(row),
    };
  });
  const auctions = fixtureAuctions(rows);
  auctions.eventDetail = async (id) => {
    const data = parents.find((event) => event.id === id);
    return data ? { data, sessions: rows.filter((row) => row.eventId === id) } : null;
  };
  auctions.sessionDetail = async (id) => {
    const data = rows.find((row) => row.id === id);
    return data ? { data, event: parents.find((p) => p.id === data.eventId)! } : null;
  };
  auctions.listEvents = async (q, now) => {
    const day = (date: string) => Date.parse(date + 'T00:00:00+08:00');
    const list = parents.filter(
      (p) =>
        (!q.q || p.title.includes(q.q)) &&
        (!q.city || p.city === q.city) &&
        (!q.status || p.status === q.status) &&
        (!q.activeOnly || Date.parse(p.endsAt) > now.getTime()) &&
        (!q.dateFrom || Date.parse(p.endsAt) > day(q.dateFrom)) &&
        (!q.dateTo || Date.parse(p.startsAt) < day(q.dateTo) + 86400000) &&
        (!q.endedBy || Date.parse(p.endsAt) < day(q.endedBy) + 86400000),
    );
    return {
      data: list
        .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id.localeCompare(b.id))
        .slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
      total: list.length,
      isDemo: true,
    };
  };
  return {
    auctions,
    resolveName: (name: string, text: string) => {
      const selected = rows.filter(
        (s) =>
          s.title.startsWith(name) &&
          (!text.includes('北京') || s.city === '北京') &&
          (!text.includes('上海') || s.city === '上海'),
      );
      return selected.length === 1 ? name : '';
    },
    sessions: rows.map(({ id, title }) => ({ id, title })),
  };
}

export const sessionNames = localCatalogue().sessions.map(({ title }) => title.split(/[—·]/u)[0]!);
// Offline similarity stand-in for the cloud index, with no subject vocabulary.
export function overlap(question: string, text: string) {
  const grams = [...question.matchAll(/(?=(\p{L}{2}))/gu)].map((m) => m[1]!);
  return [...new Set(grams)].filter((g) => text.includes(g)).length;
}
const snapshot = resource('knowledge/reference.json');
if (createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') !== referenceDigest)
  throw Error('Unexpected local guide snapshot');
const guide = z
  .object({
    documents: z.array(
      z.object({
        title: z.string(),
        chunks: z.array(z.string()),
        questions: z.array(z.string()).optional(),
      }),
    ),
  })
  .parse(snapshot).documents;
export function guideAliases(title: string) {
  return [title, ...(guide.find((doc) => doc.title === title)?.questions ?? [])].join(' ');
}
export function guideTitleScore(text: string) {
  return Math.max(0, ...guide.map((doc) => overlap(text, doc.title)));
}
export function hasGuideMatch(text: string) {
  return (
    guideTitleScore(text) >= 2 ||
    guide.some((doc) => doc.chunks.some((chunk) => overlap(text, chunk) >= 2))
  );
}
export function localRetriever(trace: string[]): KnowledgeRetriever {
  return {
    async retrieve(query, signal, scope, audience) {
      trace.push(scope ? '核对专场条款' : '查询通用规则');
      const samples = await guideSamples(new Date());
      signal.throwIfAborted();
      return samples
        .flatMap(({ id, payload }) => {
          if (!appliesTo(payload.scope, scope, audience)) return [];
          const { title, text, documentId, version, url, originalText } = payload;
          const score = overlap(query, text);
          if (!score) return [];
          return [
            {
              id,
              documentId,
              title,
              version,
              url,
              text,
              excerpt: text,
              score,
              scope: payload.scope,
              ...(originalText && { originalText }),
            },
          ];
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 10);
    },
  };
}
