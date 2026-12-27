import { appendFile, writeFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { setGlobalProxyFromEnv } from 'node:http';
import { chromium } from '@playwright/test';
const connection = process.env.DEMO_TEST_DATABASE_URL;
const u = URL.parse(connection ?? '');
if (!u || !['postgres:', 'postgresql:'].includes(u.protocol))
  throw Error('Set DEMO_TEST_DATABASE_URL to a local, empty pgvector database');
const file = process.argv[2] ?? 'tests/fixtures/shopper-regression.json';
const { groups: tests } = JSON.parse(await readFile(file, 'utf8'));
const ids = new Set();
if (!Array.isArray(tests) || !tests.length) throw Error('Expected question groups');
for (const group of tests) {
  if (!Array.isArray(group) || !group.length) throw Error('Empty conversation');
  for (const [id, question] of group) {
    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      ids.has(id) ||
      typeof question !== 'string' ||
      !question.trim() ||
      question.length > 1200
    )
      throw Error('Invalid question');
    ids.add(id);
  }
}
if (ids.size > 30) throw Error('Run at most 30 questions per suite');
if (u.hostname !== '127.0.0.1' || u.pathname !== '/auction_demo_qa' || u.search)
  throw Error('Expected dedicated disposable local QA database');
Object.assign(process.env, {
  DATABASE_URL: connection,
  DATABASE_URL_UNPOOLED: connection,
  CHECKPOINT_DATABASE_URL: connection,
  DEMO_BUDGET_SCOPE: 'development',
  SESSION_SECRET: randomBytes(32).toString('hex'),
  WORKER_CONCURRENCY: '3',
});
const { Pool } = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const { loadDemoEnv } = await import('../apps/api/dist/cloud/env.js');
loadDemoEnv();
if (process.env.HTTPS_PROXY)
  setGlobalProxyFromEnv({
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: 'localhost,127.0.0.1,::1',
  });
const pool = new Pool({ connectionString: connection });
let browser, api;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) {
    url.searchParams.set('__route', url.pathname.slice(5));
    req.url = '/api' + url.search;
    return api(req, res);
  }
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  const asset = /^\/assets\/[\w-]+\.(js|css|png|webp)$/.exec(path);
  if (!asset && path !== '/index.html') return res.writeHead(404).end();
  const mime = asset
    ? { js: 'text/javascript', css: 'text/css', png: 'image/png', webp: 'image/webp' }[asset[1]]
    : 'text/html';
  const body = await readFile('dist' + path);
  res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' }).end(body);
});
try {
  const guard = await pool.query(
    "SELECT current_database()='auction_demo_qa' AND to_regnamespace('app') IS NULL AND to_regnamespace('guardian_demo') IS NULL AS ok",
  );
  if (!guard.rows[0]?.ok) throw Error('Expected an empty local QA database');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  process.env.WEB_ORIGIN = origin;
  const { setupDemo } = await import('../apps/api/dist/cloud/setup.js');
  const { createEmbedder } = await import('../apps/api/dist/cloud/embeddings.js');
  const ready = await setupDemo(pool, createEmbedder(process.env, pool));
  console.log('setup', ready);
  const data = await pool.query(
    "select title,to_char(starts_at at time zone 'Asia/Shanghai','YYYY-MM-DD HH24:MI') as local_start from app.auction_events order by starts_at",
  );
  console.log('local schedule', data.rows);
  api = (await import('../api/index.mjs')).default;
  const base = origin + '/';
  browser = await chromium.launch({ headless: true });
  await mkdir('.local', { recursive: true });
  const out = '.local/shopper-' + Date.now() + '.jsonl';
  console.log('Output', out);
  await writeFile(out, '', { flag: 'wx' });
  for (const qs of tests) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    });
    const dialog = page.getByRole('dialog');
    const log = page.getByRole('log');
    const input = dialog.getByRole('textbox');
    const buttons = dialog.getByRole('button', { name: '发送', exact: true });

    await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await input.waitFor({ state: 'visible', timeout: 8500 });
    let lastStatus = 0;
    page.on('response', (res) => {
      if (res.url().endsWith('/messages') && res.request().method() === 'POST')
        lastStatus = res.status();
    });
    for (const [i, q] of qs) {
      const answers = log.locator('.row:not(.mine) .bubble');
      const before = await answers.count();
      const mine = await log.locator('.mine').count();
      await input.fill(q);
      const began = Date.now();
      lastStatus = 0;
      await buttons.click({ timeout: 15000 });
      console.log('asked', i);
      let status = '',
        body = '',
        ended = false;
      for (let n = 0; n < 155; n++) {
        await page.waitForTimeout(450);
        const count = await answers.count();
        const user = await log.locator('.mine').count();
        const busy = await log.locator('p.status[role=status]').count();
        const errors = await dialog
          .locator('p[role=alert],p.status:not([role=status])')
          .allInnerTexts();
        status = errors.join(' ');
        if (!busy && (user > mine || status) && (count > before || status)) {
          await page.waitForTimeout(600);
          body = (await answers.allInnerTexts()).slice(before).join('\n');
          ended = true;
          break;
        }
      }
      if (!ended) body = (await answers.allInnerTexts()).slice(before).join('\n');
      const seconds = Math.round((Date.now() - began) / 100) / 10;
      console.log('complete', i, lastStatus, seconds, ended);
      // The runner is serial and owns this disposable database. Capture
      // public tool categories and counts only, never prompts or private traces.
      const { rows: decisions } = await pool.query(`
        SELECT plan->'research'->>'tool' AS tool,
          (result->'study'->>'rounds')::int AS rounds,
          result->'study'->>'stop' AS stop,
          jsonb_array_length(result->'study'->'facts') AS records
        FROM app.workflow_tasks
        WHERE run_id=(SELECT id FROM app.workflow_runs ORDER BY created_at DESC LIMIT 1)
        ORDER BY display_order`);
      await appendFile(
        out,
        JSON.stringify({
          i,
          q,
          status: lastStatus,
          seconds,
          body,
          notice: status,
          ended,
          decisions,
        }) + '\n',
      );
      if (!ended || !body.trim() || status || lastStatus !== 202) process.exitCode = 1;
      if (!ended) break;
    }

    await page.close();
  }
  const usage = (
    await pool.query(
      `SELECT operation,model,count(*) AS n,round(sum(cost_nanos)::numeric/1000000000,6) AS usd,
        count(*) FILTER (WHERE cost_nanos IS NULL) AS pending,
        percentile_disc(0.5) WITHIN GROUP (ORDER BY latency_ms) AS median_ms
       FROM guardian_demo.inference_usage GROUP BY operation,model ORDER BY operation`,
    )
  ).rows;
  console.log('usage', usage);
  await writeFile(out + '.aggregate', JSON.stringify(usage));
} catch (e) {
  console.log(
    'QA_ERROR',
    e.code ?? e.name,
    e.cause?.code,
    e.status,
    'Check the local database, browser and service configuration',
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  await pool.end();
  server.closeAllConnections();
  server.close();
  process.exit(process.exitCode || 0);
}
