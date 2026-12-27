import { Pool } from 'pg';
import { loadDemoEnv } from './env.js';
import { limits, allowances, dollars, demoTimeZone } from './budget.js';
import { sameDemoDatabase } from './guard.js';

loadDemoEnv();
if (!sameDemoDatabase(process.env)) throw Error('Check demo database configuration.');
const { total, daily } = limits(process.env);
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 10000,
});
try {
  const { rows } = await db.query(`
    SELECT scope, model, operation, count(*)::int AS calls,
      sum(input_tokens)::int AS input, sum(output_tokens)::int AS output,
      percentile_disc(0.5) WITHIN GROUP (ORDER BY input_tokens) AS input_p50,
      percentile_disc(0.95) WITHIN GROUP (ORDER BY input_tokens) AS input_p95,
      sum(cached_tokens)::int AS cached, sum(write_tokens)::int AS writes,
      sum(reasoning_tokens)::int AS reasoning, count(*) FILTER (WHERE cost_nanos IS NULL)::int AS pending,
      coalesce(sum(cost_nanos),0)::float8 AS cost,
      coalesce(sum(reserved_nanos) FILTER (WHERE cost_nanos IS NULL),0)::float8 AS held,
      round(avg(latency_ms))::int AS avg_ms
    FROM guardian_demo.inference_usage
    GROUP BY scope,model,operation ORDER BY scope,model,operation`);
  const context = await db.query(`
    SELECT count(*)::int AS snapshots,
      round(avg(jsonb_array_length(history->'history')),1) AS avg_messages,
      count(*) FILTER (WHERE history#>'{memory,preferences}' <> '{}'::jsonb)::int AS with_preferences,
      count(*) FILTER (WHERE history->'memory' ? 'lastResult')::int AS with_catalogue,
      count(*) FILTER (WHERE (history->>'compactedLists')::int > 0)::int AS with_compaction
    FROM app.workflow_runs WHERE history->>'version'='2'
  `);
  console.table(context.rows);
  const usd = (n: number) => '$' + (n / dollars).toFixed(6);
  console.table(rows.map((row) => ({ ...row, cost: usd(row.cost), held: usd(row.held) })));
  const used = rows.reduce((sum, r) => sum + r.cost + r.held, 0);
  for (const [scope, limit] of Object.entries(allowances)) {
    const spent = rows
      .filter((r) => r.scope === scope)
      .reduce((sum, r) => sum + r.cost + r.held, 0);
    console.log(scope, usd(spent), '/', usd(limit * dollars));
  }
  console.log('Total including reservations', usd(used), '/', usd(total));
  const today = await db.query(
    'SELECT requests FROM guardian_demo.daily_usage WHERE day=(now() AT TIME ZONE $1)::date',
    [demoTimeZone],
  );
  console.log(
    `Deployed requests today (${demoTimeZone})`,
    today.rows[0]?.requests ?? 0,
    '/',
    daily,
  );
} catch {
  console.error('Unable to read the demo ledger. Check the database and run pnpm demo:setup.');
  process.exitCode = 1;
} finally {
  await db.end();
}
