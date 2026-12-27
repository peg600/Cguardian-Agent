import { Pool } from 'pg';
import { loadDemoEnv } from './env.js';
import { createEmbedder } from './embeddings.js';
import { setupDemo, refreshGuides } from './setup.js';
import { sameDemoDatabase } from './guard.js';

loadDemoEnv();
if (process.env.DATABASE_URL && !sameDemoDatabase(process.env))
  throw Error('Use the same demo endpoint and database for both connection strings.');
const connectionString = process.env.CHECKPOINT_DATABASE_URL;
const target = URL.parse(connectionString ?? '');
if (
  !target ||
  !['postgres:', 'postgresql:'].includes(target.protocol) ||
  target.hostname.includes('-pooler.') ||
  !target.pathname.slice(1)
)
  throw Error('Set DATABASE_URL_UNPOOLED or CHECKPOINT_DATABASE_URL to a direct demo connection.');
const pool = new Pool({
  connectionString,
  max: 3,
  connectionTimeoutMillis: 20000,
  query_timeout: 30000,
});
try {
  const catalogueOnly = process.argv.includes('--catalogue-only');
  const guidesOnly = process.argv.includes('--guides-only');
  if (catalogueOnly && guidesOnly) throw Error('Incompatible setup modes');
  const counts = guidesOnly
    ? await refreshGuides(pool, createEmbedder(process.env, pool))
    : await setupDemo(pool, catalogueOnly ? null : createEmbedder(process.env, pool));
  console.info(guidesOnly ? 'Demo guides ready' : 'Demo catalogue ready', counts);
} catch (error) {
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  console.error(
    'Demo setup failed. Check direct database access, an empty demo schema, vector support and OpenAI credits.',
    /^[A-Z0-9_]{4,32}$/.test(code) ? code : '',
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
