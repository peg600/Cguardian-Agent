import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { loadRootEnv } from '../config.js';
import { auctionEvents, auctions } from './schema.js';
import { sampleAutumnCatalogue } from './seeds/sample.js';

// Optional one-time parent records for the catalogue ingestion exercise.
// The import path is distinct from the rolling demo seed. Never update collisions.
loadRootEnv();
const target = URL.parse(process.env.DATABASE_URL ?? '');
if (
  !target ||
  !['postgresql:', 'postgres:'].includes(target.protocol) ||
  target.hostname !== '127.0.0.1' ||
  target.port !== '5433' ||
  target.pathname !== '/auction_agent' ||
  target.search ||
  target.hash
)
  throw Error('This seed is limited to the local auction_agent database.');
const { event, sessions } = sampleAutumnCatalogue();
const pool = new Pool({
  connectionString: target.href,
  max: 1,
  connectionTimeoutMillis: 3000,
  statement_timeout: 10000,
});
try {
  await drizzle(pool).transaction(async (tx) => {
    await tx.insert(auctionEvents).values(event);
    await tx.insert(auctions).values(sessions);
  });
  console.info('Imported one synthetic event and ' + sessions.length + ' synthetic sessions.');
} catch {
  console.error('Import rolled back. Check migrations and duplicate sample identifiers.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
