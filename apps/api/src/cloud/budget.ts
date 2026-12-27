import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createLazyPool } from '../db/pool.js';
import { AgentError, checkAbort, integerSetting } from '../agent/errors.js';
import { astra, sol, embeddingModel, type DemoModel } from './models.js';

const pool = createLazyPool(undefined, { max: 3 });
export const closeBudget = pool.close;
export const demoTimeZone = 'Asia/Shanghai';
export const dollars = 1_000_000_000;
export const allowances = { development: 5, eval: 5, demo: 15 };

// Standard short-context rates in nanodollars per token, including cache writes.
const prices = {
  [astra]: { input: 8000, output: 40000, cached: 400, write30: 10000, write12: 20000 },
  [sol]: { input: 2000, output: 10000, cached: 100, write30: 2500, write12: 5000 },
  [embeddingModel]: { input: 20, output: 0, cached: 0, write30: 20, write12: 20 },
};

const count = z.int().nonnegative();
const usage = z.object({
  input_tokens: z.int().positive(),
  output_tokens: count,
  total_tokens: count.optional(),
  input_tokens_details: z
    .object({
      cached_tokens: count.optional(),
      cache_write_tokens: count.optional(),
      cache_write_tokens_details: z
        .object({ ttl_12h_tokens: count.optional(), ttl_30m_tokens: count.optional() })
        .optional(),
    })
    .nullish(),
  output_tokens_details: z.object({ reasoning_tokens: count.optional() }).nullish(),
});

export function charge(model: DemoModel, value: unknown) {
  const result = usage.safeParse(value);
  if (!result.success) return;
  const {
    input_tokens: input,
    output_tokens: output,
    input_tokens_details: details,
    output_tokens_details,
  } = result.data;
  const cached = details?.cached_tokens ?? 0;
  if (result.data.total_tokens !== undefined && result.data.total_tokens !== input + output) return;
  const writes = details?.cache_write_tokens_details;
  const short = writes?.ttl_30m_tokens ?? 0;
  const long = writes?.ttl_12h_tokens ?? 0;
  const written = details?.cache_write_tokens ?? short + long;
  const reasoning = output_tokens_details?.reasoning_tokens ?? 0;
  if (cached + written > input || written < short + long || reasoning > output) return;
  const p = prices[model];
  const cost =
    (input - cached - written) * p.input +
    cached * p.cached +
    short * p.write30 +
    (written - short) * p.write12 +
    output * p.output;
  return { input, output, cached, written, reasoning, cost };
}

export function limits(env: NodeJS.ProcessEnv) {
  // Deployment signals take precedence over a copied local budget scope.
  const deployed =
    env.NODE_ENV === 'production' ||
    env.VERCEL === '1' ||
    env.VERCEL_ENV === 'production' ||
    env.VERCEL_ENV === 'preview';
  const local = env.NODE_ENV === 'development' || env.VERCEL_ENV === 'development';
  const scope = z
    .enum(['development', 'eval', 'demo'])
    .safeParse(deployed ? 'demo' : (env.DEMO_BUDGET_SCOPE ?? (local ? 'development' : 'demo')));
  const usd = Number(env.DEMO_BUDGET_USD ?? '25');
  if (!scope.success || !Number.isFinite(usd) || usd <= 0 || usd > 25)
    throw new AgentError('AGENT_CONFIG', '演示费用配置无效。');
  return {
    scope: scope.data,
    total: Math.floor(usd * dollars),
    bucket: allowances[scope.data] * dollars,
    daily: integerSetting(env, 'DEMO_DAILY_LIMIT', 300, 100000),
  };
}

interface Request {
  model: DemoModel;
  operation: string;
  body: unknown;
  maxOutput: number;
  signal?: AbortSignal;
}

// Serialize only the admission decision, never a network request to the model.
// Missing usage (including disconnects) keeps the full reservation in the ledger.
export async function reserveInference(env: NodeJS.ProcessEnv, request: Request, db?: Pool) {
  const limit = limits(env);
  const { model, operation, maxOutput, signal } = request;
  if (signal) checkAbort(signal);
  const bytes = Buffer.byteLength(JSON.stringify(request.body));
  if (bytes > 128_000) throw new AgentError('DEMO_REQUEST_TOO_LARGE', '本次请求过长，请缩短问题。');
  const price = prices[model];
  const reserved = (bytes + 1024) * price.write12 + maxOutput * price.output;
  const id = randomUUID();
  const ledger = db ?? pool.get();
  const client = await ledger.connect();
  let committed = false;
  let discard = false;
  try {
    await client.query(
      'BEGIN ISOLATION LEVEL READ COMMITTED; SELECT pg_advisory_xact_lock(2061127, 7)',
    );
    if (signal) checkAbort(signal);
    // Use the same instant for the counter and ledger, even if the lock spans midnight.
    const {
      rows: [admission],
    } = await client.query<{ affordable: boolean; admitted: boolean }>(
      `WITH totals AS (
          SELECT coalesce(sum(coalesce(cost_nanos,reserved_nanos)),0) AS total,
            coalesce(sum(coalesce(cost_nanos,reserved_nanos)) FILTER (WHERE scope=$1),0) AS bucket
          FROM guardian_demo.inference_usage
        ), affordable AS (
          SELECT 1 FROM totals
          WHERE total+$2::bigint <= $3::bigint AND bucket+$2::bigint <= $4::bigint
        ), counted AS (
          INSERT INTO guardian_demo.daily_usage AS d (day, requests)
          SELECT (statement_timestamp() AT TIME ZONE $9)::date,1 FROM affordable WHERE $1='demo'
          ON CONFLICT (day) DO UPDATE SET requests=d.requests+1 WHERE d.requests<$5
          RETURNING day
        ), reserved AS (
          INSERT INTO guardian_demo.inference_usage (id,scope,model,operation,reserved_nanos,created_at)
          SELECT $6,$1,$7,$8,$2::bigint,statement_timestamp() FROM affordable
          WHERE $1<>'demo' OR EXISTS (SELECT 1 FROM counted)
          RETURNING id
        )
        SELECT EXISTS (SELECT 1 FROM affordable) AS affordable,
               EXISTS (SELECT 1 FROM reserved) AS admitted`,
      [
        limit.scope,
        reserved,
        limit.total,
        limit.bucket,
        limit.daily,
        id,
        model,
        operation,
        demoTimeZone,
      ],
    );
    if (!admission) throw new AgentError('AGENT_CONFIG', '无法确认请求额度。');
    if (!admission.affordable) throw new AgentError('DEMO_BUDGET_LIMIT', '演示累计费用预算不足。');
    if (!admission.admitted) throw new AgentError('DEMO_DAILY_LIMIT', '今日演示请求次数已用完。');
    if (signal) checkAbort(signal);
    await client.query('COMMIT');
    committed = true;
    // Cancellation during COMMIT is still pre-dispatch. Refund only this unsent request.
    if (signal?.aborted) {
      await client.query(
        `WITH refunded AS (
          DELETE FROM guardian_demo.inference_usage WHERE id=$1 AND cost_nanos IS NULL
          RETURNING scope, (created_at AT TIME ZONE $2)::date AS day
        )
        UPDATE guardian_demo.daily_usage d SET requests=d.requests-1
        FROM refunded r WHERE r.scope='demo' AND d.day=r.day`,
        [id, demoTimeZone],
      );
      checkAbort(signal);
    }
  } catch (error) {
    if (!committed)
      await client.query('ROLLBACK').catch(() => {
        discard = true;
      });
    throw error;
  } finally {
    client.release(discard);
  }
  const start = Date.now();
  return async (value: unknown) => {
    const bill = charge(model, value);
    if (!bill) return;
    await ledger.query(
      `UPDATE guardian_demo.inference_usage SET input_tokens=$2,output_tokens=$3,
          cached_tokens=$4,write_tokens=$5,reasoning_tokens=$6,cost_nanos=$7,latency_ms=$8
        WHERE id=$1 AND cost_nanos IS NULL`,
      [
        id,
        bill.input,
        bill.output,
        bill.cached,
        bill.written,
        bill.reasoning,
        bill.cost,
        Date.now() - start,
      ],
    );
  };
}
