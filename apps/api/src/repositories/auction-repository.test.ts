import { describe, expect, it, vi } from 'vitest';
import { createAuctionRepository } from './auction-repository.js';

const statements = vi.hoisted(() => vi.fn<(sql: string, values: unknown[]) => void>());
vi.mock('../db/pool.js', () => ({
  createLazyPool: () => ({
    get: () => ({
      connect: async () => ({
        release: () => {},
        query: async (sql: string, values: unknown[] = []) => {
          if (sql.startsWith('SELECT NOT EXISTS')) return { rows: [{ isDemo: false }] };
          if (sql.startsWith('SELECT')) statements(sql, [...values]);
          return { rows: [] };
        },
      }),
    }),
  }),
}));

describe('auction event time predicates', () => {
  const now = new Date('2026-12-25T02:00:00Z');
  const repository = createAuctionRepository();
  it('excludes events ending at or before now from both the count and the ordered page', async () => {
    statements.mockClear();
    await repository.listEvents({ activeOnly: true, city: '北京', page: 2, pageSize: 5 }, now);
    const condition = 'WHERE e.is_demo=$1 AND e.city=$2 AND e.ends_at > $3';
    expect(statements).toHaveBeenCalledTimes(2);
    expect(statements.mock.calls[0]).toEqual([
      expect.stringContaining(condition),
      [false, '北京', now],
    ]);
    expect(statements.mock.calls[1]).toEqual([
      expect.stringContaining(condition + ' ORDER BY e.starts_at ASC,e.id ASC LIMIT $4 OFFSET $5'),
      [false, '北京', now, 5, 5],
    ]);
  });
  it('includes multi-day events overlapping the requested Beijing calendar days', async () => {
    statements.mockClear();
    await repository.listEvents(
      { dateFrom: '2026-11-01', dateTo: '2026-11-02', page: 1, pageSize: 5 },
      now,
    );
    expect(statements.mock.calls[0]).toEqual([
      expect.stringContaining('e.ends_at > $2 AND e.starts_at < $3'),
      [false, new Date('2026-10-31T16:00:00Z'), new Date('2026-11-02T16:00:00Z')],
    ]);
  });
  it('leaves unfiltered catalogue API calls unchanged', async () => {
    statements.mockClear();
    await repository.listEvents({ page: 1, pageSize: 5 }, now);
    expect(statements.mock.calls[0]).toEqual([
      expect.stringMatching(/WHERE e\.is_demo=\$1$/u),
      [false],
    ]);
  });
});
