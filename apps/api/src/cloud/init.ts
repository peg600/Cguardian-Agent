import { Pool } from 'pg';
import { loadDemoEnv } from './env.js';
import { createEmbedder } from './embeddings.js';
import { setupDemo } from './setup.js';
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
const pool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 10000 });
try {
  const catalogueOnly = process.argv.includes('--catalogue-only');
  const counts = await setupDemo(pool, catalogueOnly ? null : createEmbedder(process.env, pool));
  console.info('Demo catalogue ready', counts);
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
