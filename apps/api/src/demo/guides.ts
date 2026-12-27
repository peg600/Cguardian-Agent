import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { referenceDigest, sourceManifestSchema } from '@auction/contracts';
import { normalizeIndependentQuestion, type ReviewedFaqLookup } from '../tools/reviewed-faq.js';
import { policyAudience } from '../tools/knowledge.js';
import { appliesTo } from '../adapters/ragflow.js';

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL('../../../../' + path, import.meta.url), 'utf8'));
}
export async function guideSamples(now: Date) {
  const snapshot = await json('knowledge/reference.json');
  if (createHash('sha256').update(JSON.stringify(snapshot)).digest('hex') !== referenceDigest)
    throw Error('Unexpected guide snapshot');
  const docs = z
    .object({
      documents: z.array(
        z.object({
          title: z.string(),
          url: z.string(),
          chunks: z.array(z.string().min(1).max(2000)).min(1),
          questions: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
        }),
      ),
    })
    .parse(snapshot).documents;
  const { sources } = sourceManifestSchema.parse(await json('knowledge/sources.example.json'));
  if (docs.length !== sources.length) throw Error('Guide inventory mismatch');
  const aliases = new Set<string>();
  const guides = sources.flatMap((source) => {
    const doc = docs.find((d) => d.title === source.title && d.url === source.url);
    if (
      !doc ||
      !source.approved ||
      !source.scope ||
      !['general', 'session'].includes(source.scope.kind)
    )
      throw Error('Invalid sample document or scope');
    const { documentId, version, title, scope, effectiveAt, expiresAt } = source;
    if (Date.parse(effectiveAt) > +now || Date.parse(expiresAt) <= +now) return [];
    const questions = (doc.questions ?? []).map(normalizeIndependentQuestion);
    if (questions.length && (doc.chunks.length !== 1 || scope.kind !== 'general'))
      throw Error('An FAQ must reference a single general guide passage');
    for (const question of questions) {
      if (!question || aliases.has(question)) throw Error('Invalid or ambiguous FAQ');
      aliases.add(question);
    }
    const url = doc.url.startsWith('https://www.cguardian.com/help-center/') ? doc.url : null;
    const ids = doc.chunks.map((_, i) => documentId + '-' + i);
    if (Object.keys(source.originalTexts ?? {}).some((id) => !ids.includes(id)))
      throw Error('Guide original does not match a chunk');
    return doc.chunks.map((text, i) => {
      const id = ids[i]!;
      const originalText = source.originalTexts?.[id];
      return {
        id,
        kind: 'guide',
        body: title + ' ' + text,
        payload: {
          documentId,
          version,
          title,
          scope,
          effectiveAt,
          expiresAt,
          text,
          url,
          questions,
          ...(originalText && { originalText }),
        },
      };
    });
  });
  if (!guides.length) throw Error('No current demo guides');
  return guides;
}

export const localFaq: ReviewedFaqLookup = async (question, signal) => {
  signal.throwIfAborted();
  const key = normalizeIndependentQuestion(question);
  if (!key || key.length > 200) return null;
  const guides = await guideSamples(new Date());
  signal.throwIfAborted();
  const hit = guides.find(
    ({ payload }) =>
      payload.questions.includes(key) &&
      appliesTo(payload.scope, undefined, policyAudience(question)),
  );
  if (!hit) return null;
  const { text, documentId, title, version, url, originalText } = hit.payload;
  return {
    answer: text,
    source: {
      id: hit.id,
      documentId,
      title,
      version,
      url,
      excerpt: text,
      ...(originalText && { originalText }),
    },
  };
};
