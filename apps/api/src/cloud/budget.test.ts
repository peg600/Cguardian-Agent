import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { charge, limits, reserveInference } from './budget.js';
import { astra, demoRequest, embeddingModel, sol } from './models.js';

describe('demo model selection', () => {
  it.each(['customer_plan', 'customer_plan_v2', 'supervisor_synthesis', 'grounded_answer'])(
    'routes %s to Astra',
    (name) => {
      expect(demoRequest({}, name)).toEqual({
        model: astra,
        timeout: 20000,
        maxOutputTokens: 4096,
      });
    },
  );
  it.each([
    'catalogue_extract',
    'consultation_message_route',
    'consultation_fields',
    'knowledge_ranking',
    'agent_decision',
    'policy_evidence_layout',
    'grounded_answer_fast',
    'auction_arguments',
  ])('routes %s to Sol and leaves space for reasoning', (name) => {
    expect(demoRequest({}, name, 100)).toEqual({
      model: sol,
      timeout: 12000,
      maxOutputTokens: 1024,
    });
  });
  it.each([
    [{}, 'demo'],
    [{ NODE_ENV: 'development' }, 'development'],
    [{ DEMO_BUDGET_SCOPE: 'development' }, 'development'],
    [{ DEMO_BUDGET_SCOPE: 'eval' }, 'eval'],
    [{ NODE_ENV: 'development', DEMO_BUDGET_SCOPE: 'demo' }, 'demo'],
    [{ NODE_ENV: 'production', DEMO_BUDGET_SCOPE: 'development' }, 'demo'],
    [{ VERCEL_ENV: 'preview', DEMO_BUDGET_SCOPE: 'development' }, 'demo'],
    [{ VERCEL_ENV: 'production', DEMO_BUDGET_SCOPE: 'eval' }, 'demo'],
  ] as const)('resolves the daily counter scope for %o', (env, scope) => {
    expect(limits(env).scope).toBe(scope);
  });

  it('rejects unpriced models and invalid limits before making a call', () => {
    expect(() => demoRequest({ OPENAI_CHAT_MODEL: 'unknown' }, 'catalogue_extract')).toThrow();
    expect(() => demoRequest({ MODEL_TIMEOUT_MS: '0' }, 'customer_plan')).toThrow();
    for (const usd of ['0', 'NaN', '26']) expect(() => limits({ DEMO_BUDGET_USD: usd })).toThrow();
    expect(() => limits({ DEMO_BUDGET_SCOPE: 'unknown' })).toThrow();
    expect(limits({ VERCEL: '1', DEMO_BUDGET_SCOPE: 'development' })).toMatchObject({
      scope: 'demo',
      daily: 300,
      bucket: 15e9,
      total: 25e9,
    });
  });
});

describe('usage settlement in nanodollars', () => {
  it('rejects oversized input separately before reserving any quota', async () => {
    const db = { connect: vi.fn() };
    await expect(
      reserveInference(
        {},
        {
          model: sol,
          operation: 'research_plan',
          body: 'x'.repeat(128_000),
          maxOutput: 100,
        },
        db as unknown as Pool,
      ),
    ).rejects.toMatchObject({ code: 'DEMO_REQUEST_TOO_LARGE' });
    expect(db.connect).not.toHaveBeenCalled();
  });

  it.each(['BEGIN', 'INSERT INTO guardian_demo.inference_usage', 'COMMIT'])(
    'does not bill a request cancelled during %s',
    async (step) => {
      const controller = new AbortController();
      const calls: string[] = [];
      const client = {
        release: vi.fn(),
        query: vi.fn(async (sql: string) => {
          calls.push(sql);
          if (step === 'COMMIT' ? sql === step : sql.includes(step)) controller.abort();
          return { rows: [{ affordable: true, admitted: true }] };
        }),
      };
      const db = { connect: async () => client } as unknown as Pool;
      await expect(
        reserveInference(
          {},
          {
            model: astra,
            operation: 'customer_plan_v2',
            body: {},
            maxOutput: 4096,
            signal: controller.signal,
          },
          db,
        ),
      ).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
      expect(client.release).toHaveBeenCalledOnce();
      if (step === 'COMMIT') {
        expect(calls.join(' ')).toContain('DELETE FROM guardian_demo.inference_usage');
        expect(calls.join(' ')).toContain('requests=d.requests-1');
        expect(client.query).toHaveBeenCalledWith(
          expect.stringContaining('created_at AT TIME ZONE $2'),
          [expect.any(String), 'Asia/Shanghai'],
        );
      } else {
        expect(calls).toContain('ROLLBACK');
        expect(calls).not.toContain('COMMIT');
      }
    },
  );
  it('bills cached tokens and both write lifetimes exactly once', () => {
    const usage = {
      input_tokens: 12000,
      output_tokens: 2000,
      input_tokens_details: {
        cached_tokens: 4000,
        cache_write_tokens: 7000,
        cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 },
      },
      output_tokens_details: { reasoning_tokens: 1000 },
    };
    expect(charge(astra, usage)).toMatchObject({ cost: 199600000, reasoning: 1000 });
    expect(charge(sol, usage)?.cost).toEqual(49900000);
    expect(charge(embeddingModel, { input_tokens: 1000, output_tokens: 0 })?.cost).toEqual(20000);
  });
  it('keeps reservations for absent or inconsistent usage', () => {
    expect(charge(sol, undefined)).toBeUndefined();
    expect(charge(sol, { input_tokens: 0, output_tokens: 0 })).toBeUndefined();
    expect(charge(sol, { input_tokens: 2, output_tokens: 1, total_tokens: 380 })).toBeUndefined();
    expect(
      charge(sol, {
        input_tokens: 1,
        output_tokens: 2,
        input_tokens_details: { cached_tokens: 2 },
      }),
    ).toBeUndefined();
    expect(
      charge(sol, {
        input_tokens: 5,
        output_tokens: 1,
        output_tokens_details: { reasoning_tokens: 2 },
      }),
    ).toBeUndefined();
  });
});
