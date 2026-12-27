import { expect, it, vi } from 'vitest';
import { visibleReferences } from '@auction/contracts';
import { guideSamples, localFaq } from './guides.js';

it('keeps all guide summaries and FAQ answers out of public quotations', async () => {
  const now = new Date('2026-12-27T08:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now });
  try {
    const samples = await guideSamples(now);
    expect(samples).toHaveLength(31);
    expect(new Set(samples.map((s) => s.payload.documentId)).size).toBe(27);
    const links = new Set<string>();
    const signal = new AbortController().signal;
    let aliases = 0;
    for (const { id, payload } of samples) {
      const refs = visibleReferences('另一条测试回答', [{ ...payload, id }]);
      if (payload.documentId.startsWith('sample-')) {
        expect(refs).toEqual([]);
        continue;
      }
      expect(refs).toEqual([
        {
          id,
          documentId: payload.documentId,
          title: payload.title,
          version: payload.version,
          url: payload.url,
        },
      ]);
      expect(payload.url).toMatch(/^https:\/\/www\.cguardian\.com\/help-center\//u);
      links.add(payload.url!);
      for (const question of payload.questions) {
        const faq = await localFaq(question, signal);
        expect(faq?.source.id, question).toBe(id);
        expect(visibleReferences(faq!.answer, [faq!.source])).toEqual(refs);
        aliases++;
      }
    }
    expect(links.size).toBe(13);
    expect(aliases).toBe(44);
  } finally {
    vi.useRealTimers();
  }
});
