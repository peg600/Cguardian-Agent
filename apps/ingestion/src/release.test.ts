import { describe, it, expect } from 'vitest';
import { batchSchema } from './file-worker.js';
import { releaseTarget } from './releases.js';

const item = {
  file: '书画 专场.docx',
  key: 'painting.2026',
  title: '提货规则',
  url: null,
  scope: { kind: 'general' },
  effectiveAt: '2026-12-01T00:00:00Z',
  expiresAt: '2027-12-01T00:00:00Z',
};
describe('document release inputs', () => {
  it('allows a named local Word or PDF file under its own source identity', () => {
    expect(batchSchema.parse([item])).toEqual([item]);
    const session = {
      ...item,
      file: 'rules.PDF',
      scope: { kind: 'session', eventId: 'ax-2026-xy001', sessionId: 'ax-2026-xy001-008-031' },
    };
    expect(batchSchema.parse([session])).toEqual([session]);
  });
  it.each([
    '../outside.pdf',
    'C:\\secret.docx',
    'http://example.org/a.pdf',
    '.hidden.pdf',
    'x.doc',
    'con.pdf',
    'x.pdf:alt',
  ])('rejects non-local or unsupported %s', (file) => {
    expect(batchSchema.safeParse([{ ...item, file }]).success).toBe(false);
  });
  it('disallows source collisions, invalid scope, authority flags and expired windows', () => {
    for (const data of [
      [item, item],
      [{ ...item, scope: { kind: 'unknown' } }],
      [{ ...item, approved: true }],
      [{ ...item, expiresAt: item.effectiveAt }],
      [
        {
          ...item,
          url: Object.assign(new URL('https://example.org/'), { username: 'invalid' }).href,
        },
      ],
    ]) {
      expect(batchSchema.safeParse(data).success).toBe(false);
    }
  });
  it('requires an explicit local opt-in even on loopback', () => {
    const daily = 'postgres://127.0.0.1:5433/auction_agent';
    expect(() => releaseTarget(daily)).toThrow();
    expect(releaseTarget(daily, true).pathname).toBe('/auction_agent');
    expect(releaseTarget('postgresql://localhost/auction_e2e_trial').pathname).toBe(
      '/auction_e2e_trial',
    );
    for (const url of [
      daily + '?host=other',
      daily + '#extra',
      'postgres://remote:5433/auction_agent',
      'postgres://127.0.0.1:5433/other',
      undefined,
    ])
      expect(() => releaseTarget(url, true)).toThrow();
  });
});
