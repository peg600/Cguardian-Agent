import type { Pool } from 'pg';
import { z } from 'zod';
import {
  answerSourceSchema,
  knowledgeScopeSchema,
  lotRowSchema,
  lotQuerySchema,
  lotRefSchema,
  type LotQuery,
  type LotRow,
} from '@auction/contracts';
import type { LotSearch } from '../adapters/lot-search.js';
import {
  appliesTo,
  type KnowledgeRetriever,
  type PolicyScope,
  type PolicyRestrictions,
} from '../adapters/ragflow.js';
import { meteredTool } from '../agent/online-runtime.js';
import { checkAbort } from '../agent/errors.js';
import type { RuntimeOptions } from '../agent/ports.js';
import { policyAudience } from '../tools/knowledge.js';
import { normalizeIndependentQuestion, type ReviewedFaqLookup } from '../tools/reviewed-faq.js';
import type { Embed } from './embeddings.js';

// Chinese bigrams keep short names and catalogue terms searchable without a tokenizer.
export function terms(text: string) {
  const words =
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
  return [
    ...new Set(
      words.flatMap((word) =>
        word.length < 3 || /^[a-z0-9]+$/.test(word)
          ? [word]
          : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)),
      ),
    ),
  ].slice(0, 80);
}

type Hit = { id: string; payload: unknown; score: number };
type Context = { onCount?: (count: number) => void; runtime?: RuntimeOptions };
const guideSchema = z.object({
  title: z.string(),
  url: z.string().startsWith('https://www.cguardian.com/help-center/').nullish(),
  text: z.string(),
  originalText: answerSourceSchema.shape.originalText,
  documentId: z.string(),
  version: z.string(),
  scope: knowledgeScopeSchema,
  effectiveAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
});
function guide(hit: Hit, scope?: PolicyScope, audience?: PolicyRestrictions) {
  const doc = guideSchema.parse(hit.payload);
  if (
    doc.scope.kind === 'unknown' ||
    !appliesTo(doc.scope, scope, audience) ||
    Date.parse(doc.effectiveAt) > Date.now() ||
    Date.parse(doc.expiresAt) <= Date.now()
  )
    return [];
  const source = answerSourceSchema.parse({
    id: hit.id,
    documentId: doc.documentId,
    title: doc.title,
    version: doc.version,
    url: doc.url ?? null,
    excerpt: doc.text,
    ...(doc.originalText && { originalText: doc.originalText }),
  });
  return [{ ...source, scope: doc.scope, text: doc.text, score: hit.score }];
}

const lotSchema = z.object({ row: lotRowSchema, recordVersion: lotRefSchema.shape.recordVersion });
function summary(row: LotRow, recordVersion: string) {
  const { title, eventId, sessionId, itemCode, lotId, artistName, creationYear, sourceUrl } = row;
  return {
    title,
    eventId,
    sessionId,
    itemCode,
    lotId,
    artistName,
    creationYear,
    sourceUrl,
    recordVersion,
  };
}

export function createSearch(db: Pool, embed: Embed) {
  // The sample corpus is small. Scan its exact cosine distances, preserving a
  // deterministic secondary key for pagination. Apply scope before truncating.
  async function ranked(
    kind: 'guide' | 'lot',
    query: string,
    signal: AbortSignal,
    runtime?: RuntimeOptions,
    seed?: { lotId: string; recordVersion: string },
  ) {
    checkAbort(signal);
    const tokens = terms(query);
    let vector: string | null = null;
    if (query && !seed) {
      try {
        const [value] = await meteredTool(runtime, 'embedding', signal, (active) =>
          embed([query], active),
        );
        vector = JSON.stringify(value);
      } catch {
        checkAbort(signal);
        // A failed embedding may fall back to lexical matches only.
        if (!tokens.length) return [];
      }
    }
    const { rows } = await db.query<Hit>(
      `
      WITH probe AS (
        SELECT $1::vector AS v WHERE $4::text IS NULL
        UNION ALL
        SELECT embedding FROM guardian_demo.search
          WHERE kind='lot' AND id=$4 AND payload->>'recordVersion'=$5
      ), scored AS (
        SELECT id,payload,
          (SELECT count(*) FROM unnest($2::text[]) t WHERE strpos(lower(body),t)>0) AS hits,
          COALESCE(1-(embedding <=> v), 0) AS cosine
        FROM guardian_demo.search CROSS JOIN probe WHERE kind=$3
      )
      SELECT id,payload, (0.7*cosine + 0.3*hits/greatest(cardinality($2::text[]),1))::float8 AS score
      FROM scored WHERE $6 OR cosine>0 OR hits>0 ORDER BY score DESC,id`,
      [vector, tokens, kind, seed?.lotId ?? null, seed?.recordVersion ?? null, !query && !seed],
    );
    checkAbort(signal);
    return rows;
  }
  // Exact aliases only. A compound question still goes through the planner.
  const findReviewedFaq: ReviewedFaqLookup = async (question, signal) => {
    checkAbort(signal);
    const key = normalizeIndependentQuestion(question);
    if (!key || key.length > 200) return null;
    const { rows } = await db.query<Hit>(
      "SELECT id,payload,1 AS score FROM guardian_demo.search WHERE kind='guide' AND (payload->'questions') ? $1",
      [key],
    );
    checkAbort(signal);
    const audience = policyAudience(question);
    const matches = rows.flatMap((row) => guide(row, undefined, audience));
    if (matches.length !== 1) return null;
    const hit = matches[0]!;
    return { answer: hit.text, source: answerSourceSchema.parse(hit) };
  };
  // Bounded index of approved general guides. The scoped and long-tail paths still
  // use the usual hybrid retrieval and evidence checks.
  const guides: import('../agent/guide-response.js').GuideIndex = async (
    signal,
    audience,
    channels,
  ) => {
    checkAbort(signal);
    const { rows } = await db.query<Hit>(
      "SELECT id,payload,1 AS score FROM guardian_demo.search WHERE kind='guide' AND payload->'scope'->>'kind'='general' AND payload->>'url' LIKE 'https://www.cguardian.com/help-center/%' ORDER BY id LIMIT 41",
    );
    checkAbort(signal);
    if (rows.length > 40) return [];
    const scopes = channels?.length
      ? channels.map((channel) => ({ ...audience, channel }))
      : [audience];
    const entries = rows
      .flatMap((row) => scopes.flatMap((scope) => guide(row, undefined, scope)).slice(0, 1))
      .map((c) => answerSourceSchema.parse(c));
    return entries.reduce((n, e) => n + e.excerpt.length, 0) > 8000 ? [] : entries;
  };
  const retriever: KnowledgeRetriever = {
    async retrieve(query, signal, scope, audience, runtime) {
      const hits = await ranked('guide', query, signal, runtime);
      return hits.flatMap((row) => guide(row, scope, audience)).slice(0, 10);
    },
    async current(sources, signal, scope, audience) {
      checkAbort(signal);
      const result = await db.query<Hit>(
        "SELECT id,payload,0 AS score FROM guardian_demo.search WHERE kind='guide' AND id=ANY($1::text[])",
        [sources.map((s) => s.id)],
      );
      checkAbort(signal);
      const current = result.rows.flatMap((row) => guide(row, scope, audience));
      return sources.every((s) =>
        current.some(
          (c) =>
            c.id === s.id &&
            c.documentId === s.documentId &&
            c.version === s.version &&
            c.url === s.url &&
            c.title === s.title &&
            (!s.originalText || s.originalText === c.originalText) &&
            c.text.includes(s.excerpt),
        ),
      );
    },
  };

  async function list(
    q: LotQuery,
    signal: AbortSignal,
    sessions?: readonly string[],
    context?: Context,
    seed?: { lotId: string; recordVersion: string },
  ) {
    const hits = await ranked(
      'lot',
      q.semanticText ?? q.similarityText ?? '',
      signal,
      context?.runtime,
      seed,
    );
    const matches = hits.flatMap((hit) => {
      const { row, recordVersion } = lotSchema.parse(hit.payload);
      if (
        row.lotId !== hit.id ||
        row.lotId === seed?.lotId ||
        q.exclude.includes(row.lotId) ||
        q.excludeItemCodes?.includes(row.itemCode) ||
        (sessions && !sessions.includes(row.sessionId)) ||
        (['eventId', 'sessionId', 'itemCode', 'title', 'artistName', 'creationYear'] as const).some(
          (key) => q[key] !== undefined && q[key] !== row[key],
        ) ||
        (q.text &&
          ![row.title, row.artistName, ...row.passages.map((p) => p.quote)].some((text) =>
            text.includes(q.text!),
          ))
      )
        return [];
      return [summary(row, recordVersion)];
    });
    context?.onCount?.(matches.length);
    const start = q.offset ?? 0;
    return matches.slice(start, start + q.limit);
  }
  const lots: LotSearch = {
    sampleOnly: true,
    search(value, signal, sessions, context) {
      const q = lotQuerySchema.parse(value);
      if (q.similarityText) throw Error('Similarity requires a reference');
      return list(q, signal, sessions, context);
    },
    async locate(value, signal) {
      const q = lotQuerySchema.parse(value);
      if ((!q.title && !q.itemCode) || q.semanticText || q.similarityText || q.offset)
        throw Error('Exact lot identity required');
      const matches = await list({ ...q, limit: Math.max(2, q.limit) }, signal);
      return matches.length === 1
        ? { outcome: 'selected', lot: matches[0]! }
        : { outcome: matches.length ? 'ambiguous' : 'no_match', matches };
    },
    async detail(value, signal) {
      const ref = lotRefSchema.partial({ recordVersion: true }).parse(value);
      checkAbort(signal);
      const { rows } = await db.query<Hit>(
        "SELECT payload FROM guardian_demo.search WHERE kind='lot' AND id=$1",
        [ref.lotId],
      );
      checkAbort(signal);
      if (!rows.length) return null;
      const { row, recordVersion } = lotSchema.parse(rows[0]!.payload);
      if (row.lotId !== ref.lotId || (ref.recordVersion && ref.recordVersion !== recordVersion))
        return null;
      return { ...summary(row, recordVersion), passages: row.passages };
    },
    async similar(ref, value, signal, sessions, context) {
      const q = lotQuerySchema.parse(value);
      if (q.semanticText) throw Error('Choose one similarity reference');
      return list(q, signal, sessions, context, lotRefSchema.parse(ref));
    },
  };
  return { retriever, lots, findReviewedFaq, guides };
}
