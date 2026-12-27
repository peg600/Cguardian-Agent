import { describe, expect, it } from 'vitest';
import { compileResearch } from './research-plan.js';
import { appliesTo } from '../adapters/ragflow.js';
import { validateReply } from './research-answer.js';

const general = {
  tool: 'guides',
  policyScope: 'general',
  filters: { channel: 'phone' },
  objective: '核对办理手续',
  needs: ['可用渠道'],
} as const;
describe('guide evidence boundaries', () => {
  it('requires a scope decision and a verified catalogue dependency', () => {
    const guide = { ...general, needs: [...general.needs] };
    const { policyScope, ...omitted } = guide;
    expect(policyScope).toBe('general');
    expect(() => compileResearch({ goals: [omitted] }, 2, 'generated')).toThrow();
    expect(() =>
      compileResearch({ goals: [{ ...guide, policyScope: 'scoped' }] }, 2, 'generated'),
    ).toThrow();
    expect(
      compileResearch({ goals: [{ ...guide, policyScope: 'unknown' }] }, 2, 'generated')[0]?.type,
    ).toBe('clarify');
  });
  it('keeps channels separate and excludes terms for a different lot', () => {
    expect(appliesTo({ kind: 'general', channel: 'simulcast' }, undefined, general.filters)).toBe(
      false,
    );
    const target = { kind: 'session' as const, eventId: 'demo-event', sessionId: 'demo-session' };
    expect(appliesTo({ kind: 'general' }, target)).toBe(false);
    expect(appliesTo({ ...target, lotId: '9' }, target, { lotIds: ['8'] })).toBe(false);
    expect(appliesTo({ ...target, lotId: '9' }, target, { lotIds: ['9'] })).toBe(true);
  });
  it('rejects ungrounded amounts and time substitutions even when all numbers occur', () => {
    const facts = [
      { kind: 'guide' as const, title: '办理时间', fields: { 资料: '10:30 到 12:00。' } },
    ];
    for (const text of ['费用 10 元。', '请于 12:30 到场。']) {
      expect(
        validateReply(
          { paragraphs: [{ text, needs: [1], evidence: [1], uncertain: false }] },
          ['办理时间'],
          facts,
        ),
      ).toBeTruthy();
    }
  });
});
