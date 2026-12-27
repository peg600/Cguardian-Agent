import type { z } from 'zod';
import { answerSourceSchema } from './workflows.js';

// Older messages include an internal excerpt. Never promote that field to a quotation.
export const referenceSchema = answerSourceSchema.omit({ excerpt: true }).extend({
  url: answerSourceSchema.shape.url.catch(null),
  originalText: answerSourceSchema.shape.originalText.catch(undefined),
});
export type Reference = z.infer<typeof referenceSchema>;

function publicLink(value: string | null) {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      /(?:^|\.)example\.(com|net|org)\.?$/iu.test(parsed.hostname)
    )
      return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function comparable(text: string) {
  return text
    .normalize('NFKC')
    .replace(/\[\d+(?:[、,]\d+)*\]/gu, '')
    .replace(/(^|\n)[ \t]*\d{1,2}(?:\.(?!\d)|、)[ \t]*/gu, '$1')
    .split(/[\n。!?]+|\.(?=\s|$)/u)
    .map((line) => line.replace(/[\s*,]+/gu, ''))
    .filter(Boolean)
    .join('\n');
}

function repeated(answer: string, quote: string) {
  // Match whole sentences. Numeric values and negations must remain distinct.
  return (
    ('\n' + answer + '\n').includes('\n' + quote + '\n') ||
    answer.replaceAll('\n', '') === quote.replaceAll('\n', '')
  );
}

// Used for API responses, local conversations and persisted message replay.
// Keep distinct passages from one document, but give a bare link only one slot.
export function visibleReferences(content: string, sources: readonly Reference[]): Reference[] {
  if (!sources.length) return [];
  const answer = comparable(content);
  const links = new Map<string, Reference>();
  const quotes: Reference[] = [];
  const seen = new Set<string>();
  const quotedLinks = new Set<string>();
  for (const source of sources) {
    const { id, documentId, title, version } = source;
    const url = publicLink(source.url);
    const label = { id, documentId, title, version, url };
    const originalText = source.originalText?.trim();
    const key = originalText && comparable(originalText);
    if (key && originalText && !repeated(answer, key) && !seen.has(key)) {
      quotes.push({ ...label, originalText });
      seen.add(key);
      if (url) quotedLinks.add(url);
    } else if (url && !links.has(url)) links.set(url, label);
  }
  for (const url of quotedLinks) links.delete(url);
  return [...quotes, ...links.values()];
}
