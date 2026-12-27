import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Pool } from 'pg';
import { z } from 'zod';
import { lotFingerprint, lotRowSchema } from '@auction/contracts';
import { auctionEvents, auctions } from '../db/schema.js';
import { createDemoCatalogue } from '../db/seeds/catalog.js';
import { sampleAutumnCatalogue } from '../db/seeds/sample.js';
import { guideSamples } from '../demo/guides.js';
import { dimensions, embeddingModel, type Embed } from './embeddings.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL('../../../../' + path, import.meta.url), 'utf8'));
}

async function samples(now: Date) {
  const guides = await guideSamples(now);
  const autumn = sampleAutumnCatalogue();
  const lots = z
    .array(lotRowSchema)
    .parse(await json('examples/catalogue/lots.json'))
    .map((row) => {
      if (!autumn.sessions.some((s) => s.id === row.sessionId && s.eventId === row.eventId))
        throw Error('Invalid sample parent');
      const { recordVersion } = lotFingerprint(row, undefined, hash);
      return {
        id: row.lotId,
        kind: 'lot',
        body: [row.title, row.artistName, ...row.passages.map((p) => p.quote)].join(' '),
        payload: { row, recordVersion },
      };
    });
  const catalogue = createDemoCatalogue(now);
  return {
    events: [...catalogue.events, { ...autumn.event, isDemo: true }],
    sessions: [...catalogue.sessions, ...autumn.sessions.map((s) => ({ ...s, isDemo: true }))],
    objects: [...guides, ...lots],
  };
}

// Only this CLI imports files and runs migrations. Serving a cold request is read-only
// with respect to schema and catalogue, even during a rolling deployment.
export async function setupDemo(pool: Pool, embed: Embed | null, now = new Date()) {
  const { events, sessions, objects } = await samples(now);
  const db = drizzle(pool);
  const guard = await pool.query(`SELECT to_regnamespace('app') IS NOT NULL AS existing,
    to_regclass('guardian_demo.installation') IS NOT NULL AS installed`);
  if (guard.rows[0].existing && !guard.rows[0].installed)
    throw Error('Refusing an existing non-demo schema');
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE SCHEMA IF NOT EXISTS guardian_demo;
    CREATE TABLE IF NOT EXISTS guardian_demo.installation (id boolean PRIMARY KEY DEFAULT true);
    CREATE TABLE IF NOT EXISTS guardian_demo.search (
      id text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('guide','lot')),
      body text NOT NULL, payload jsonb NOT NULL, fingerprint text NOT NULL,
      embedding vector(${dimensions})
    );
    CREATE TABLE IF NOT EXISTS guardian_demo.daily_usage (
      day date PRIMARY KEY, requests integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS guardian_demo.inference_usage (
      id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
      scope text NOT NULL, model text NOT NULL, operation text NOT NULL,
      reserved_nanos bigint NOT NULL, cost_nanos bigint,
      input_tokens integer, output_tokens integer, cached_tokens integer,
      write_tokens integer, reasoning_tokens integer, latency_ms integer
    );
  `);
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL('../../drizzle/', import.meta.url)),
  });
  await new PostgresSaver(pool, undefined, { schema: 'workflow' }).setup();

  const counts = await updateIndex(pool, embed, objects, { events, sessions });
  return { events: events.length, sessions: sessions.length, ...counts };
}

export async function refreshGuides(pool: Pool, embed: Embed, now = new Date()) {
  const guard = await pool.query(`SELECT to_regclass('guardian_demo.installation') IS NOT NULL
    AND EXISTS (SELECT 1 FROM guardian_demo.search WHERE kind='guide')
    AND NOT EXISTS (SELECT 1 FROM app.auction_events WHERE NOT is_demo)
    AND NOT EXISTS (SELECT 1 FROM app.auctions WHERE NOT is_demo) AS ok`);
  if (!guard.rows[0]?.ok) throw Error('Expected an initialized demo database');
  return updateIndex(pool, embed, await guideSamples(now));
}

type Samples = Awaited<ReturnType<typeof samples>>;
async function updateIndex(
  pool: Pool,
  embed: Embed | null,
  objects: Samples['objects'],
  catalogue?: Pick<Samples, 'events' | 'sessions'>,
) {
  const db = drizzle(pool);
  // Leave vectors in Postgres. Pulling every embedding through a remote connection
  // makes a metadata-only refresh as expensive as a full import.
  const cached = new Map(
    (
      await pool.query<{ id: string; fingerprint: string }>(
        'SELECT id, fingerprint FROM guardian_demo.search WHERE embedding IS NOT NULL',
      )
    ).rows.map((row) => [row.id, row.fingerprint]),
  );
  const items = objects.map((obj) => ({
    ...obj,
    fingerprint: hash(JSON.stringify([embeddingModel, dimensions, obj.body])),
  }));
  const missing = items.filter((item) => cached.get(item.id) !== item.fingerprint);
  const generated = new Map<string, string>();
  // Bootstrap the catalogue before model credentials are issued. Leave missing
  // vectors NULL so a later full import can populate them without placeholders.
  if (!embed && cached.size && missing.length)
    throw Error('A partial refresh requires a configured embedding model');
  for (let offset = 0; embed && offset < missing.length; offset += 32) {
    const batch = missing.slice(offset, offset + 32);
    const vectors = await embed(
      batch.map((item) => item.body),
      AbortSignal.timeout(45_000),
    );
    if (vectors.length !== batch.length) throw Error('Missing embeddings');
    batch.forEach((row, i) => generated.set(row.id, JSON.stringify(vectors[i])));
  }
  await db.transaction(async (tx) => {
    await tx.execute('SELECT pg_advisory_xact_lock(2061127, 6)');
    if (catalogue) {
      const { events, sessions } = catalogue;
      for (const row of events) {
        const saved = await tx
          .insert(auctionEvents)
          .values(row)
          .onConflictDoUpdate({
            target: auctionEvents.id,
            set: row,
            setWhere: eq(auctionEvents.isDemo, true),
          })
          .returning({ id: auctionEvents.id });
        if (!saved.length) throw Error('Non-demo event');
      }
      for (const row of sessions) {
        const saved = await tx
          .insert(auctions)
          .values(row)
          .onConflictDoUpdate({
            target: auctions.id,
            set: row,
            setWhere: eq(auctions.isDemo, true),
          })
          .returning({ id: auctions.id });
        if (!saved.length) throw Error('Non-demo session');
      }
    }
    const ids = sql.join(
      items.map((item) => sql`${item.id}`),
      sql`, `,
    );
    await tx.execute(sql`DELETE FROM guardian_demo.search
      WHERE (${Boolean(catalogue)} OR kind='guide') AND id NOT IN (${ids})`);
    for (const item of items) {
      const vector = generated.get(item.id);
      // A concurrent import may have invalidated a cache hit after the read.
      // In that case roll back instead of reusing a different or missing vector.
      const saved =
        await tx.execute(sql`INSERT INTO guardian_demo.search AS old (id,kind,body,payload,fingerprint,embedding)
        VALUES (${item.id},${item.kind},${item.body},${JSON.stringify(item.payload)}::jsonb,
          ${item.fingerprint},${vector ?? null}::vector)
        ON CONFLICT (id) DO UPDATE SET body=EXCLUDED.body,payload=EXCLUDED.payload,
          fingerprint=EXCLUDED.fingerprint,embedding=COALESCE(EXCLUDED.embedding,old.embedding)
        WHERE old.kind=EXCLUDED.kind AND (EXCLUDED.embedding IS NOT NULL
          OR (old.fingerprint=EXCLUDED.fingerprint AND old.embedding IS NOT NULL)
          OR (${!embed} AND old.embedding IS NULL))
        RETURNING embedding IS NOT NULL AS ready`);
      if (!saved.rows.length || (embed && !saved.rows[0]?.ready))
        throw Error('Index changed during refresh. Retry setup.');
    }
  });
  return {
    indexed: items.length,
    embedded: embed ? missing.length : 0,
    pendingEmbeddings: embed ? 0 : missing.length,
  };
}
