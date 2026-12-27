import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { refreshGuides, setupDemo } from './setup.js';
import { createSearch } from './search.js';
import { buildCloudApp } from './app.js';
import { reserveInference, dollars, demoTimeZone } from './budget.js';
import { sol } from './models.js';
import { readModelHistory } from '../repositories/model-history.js';
import { localModel } from '../demo/adapter.js';
import { createConversationResponseSchema, sendMessageResponseSchema } from '@auction/contracts';

const connectionString = process.env.DEMO_TEST_DATABASE_URL;
const vector = () => Array<number>(1024).fill(0.1);
const signal = new AbortController().signal;

// Exercise the real migrations, SQL, leases, checkpointer, GPT adapter and SSE.
// No external HTTP or provider keys are needed.
it.skipIf(!connectionString)(
  'serves verified synthetic catalogue and scoped rules through the cloud worker group',
  async () => {
    const url = new URL(connectionString!);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/auction_demo_qa' || url.search)
      throw Error('Use a dedicated loopback auction_demo_qa database');
    const pool = new Pool({ connectionString });
    const jobs = new Set<Promise<void>>();
    const origin = 'http://127.0.0.1:5173';
    vi.stubEnv('WEB_ORIGIN', origin);
    vi.stubEnv('OPENAI_API_KEY', 'fixture');
    vi.stubEnv('DEMO_DAILY_LIMIT', '100000');
    vi.stubEnv('SESSION_SECRET', randomBytes(32).toString('hex'));
    vi.stubEnv('DATABASE_URL', connectionString);
    vi.stubEnv('CHECKPOINT_DATABASE_URL', connectionString);
    vi.stubEnv('AUCTION_PROFILE', 'vercel');
    vi.stubEnv('WORKER_CONCURRENCY', '3');
    const app = buildCloudApp((job) => {
      jobs.add(job);
    });
    const operations: string[] = [];
    const opening = '还想了解其他信息吗？';
    const responseCalls = () =>
      operations.filter((name) => name === 'customer_response' || name === 'research_answer')
        .length;
    let malformedResponse = false;
    const plans: {
      question: string;
      history: unknown[];
      memory?: { preferences?: unknown; lastResult?: unknown };
    }[] = [];
    const sdk: typeof fetch = async (address, init) => {
      const request = JSON.parse(String(init?.body));
      if (String(address) === 'https://api.openai.com/v1/embeddings') {
        operations.push('embedding');
        return Response.json({
          usage: { prompt_tokens: 12, total_tokens: 12 },
          data: [{ index: 0, embedding: vector() }],
        });
      }
      if (String(address) !== 'https://api.openai.com/v1/responses')
        throw Error('Unexpected provider');
      const name = request.text.format.name;
      operations.push(name);
      const data = JSON.parse(request.input);
      if (name === 'customer_plan_v2' || name === 'research_plan') plans.push(data);
      const output =
        name === 'research_answer'
          ? malformedResponse
            ? { paragraphs: 42 }
            : await localModel.generate(name, z.unknown(), '', data, signal)
          : name === 'customer_response'
            ? malformedResponse
              ? { paragraphs: 42 }
              : {
                  paragraphs: [
                    ...(data.facts.overview ? ['{{overview}}。'] : []),
                    ...data.blocks.map((b: { slot: string }) => b.slot),
                    ...(data.facts.match ? ['{{match}}。'] : []),
                    opening,
                  ],
                  covered: data.evidence.map((e: { index: number }) => e.index),
                }
            : name === 'knowledge_ranking'
              ? { ids: data.candidates.map((c: { id: string }) => c.id) }
              : name === 'policy_evidence_layout'
                ? {
                    mode: 'combine',
                    selected: data.evidence.flatMap((e: { sentences: { id: number }[] }) =>
                      e.sentences.map((s) => s.id),
                    ),
                    followUp: 'none',
                  }
                : await localModel.generate(name, z.unknown(), '', data, signal);
      return Response.json({
        status: 'completed',
        usage: {
          input_tokens: 300,
          output_tokens: 80,
          total_tokens: 380,
          output_tokens_details: { reasoning_tokens: 24 },
        },
        output: [
          {
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: JSON.stringify(output) }],
          },
        ],
      });
    };
    vi.stubGlobal('fetch', sdk);
    try {
      const staged = await setupDemo(pool, null);
      expect(staged.embedded).toBe(0);
      const first = await setupDemo(pool, async (batch) => batch.map(vector));
      expect(first.embedded).toBe(staged.pendingEmbeddings);
      expect(first.pendingEmbeddings).toBe(0);
      expect(first.indexed).toBe(36);
      expect(
        (
          await setupDemo(pool, async () => {
            throw Error('Unexpected re-embedding');
          })
        ).embedded,
      ).toBe(0);
      const catalogue = async () =>
        (await pool.query('SELECT id,starts_at,ends_at FROM app.auction_events ORDER BY id')).rows;
      const before = await catalogue();
      const refreshed = await refreshGuides(
        pool,
        async () => {
          throw Error('Unexpected re-embedding');
        },
        new Date('2027-01-10T00:00:00Z'),
      );
      expect(refreshed).toEqual({ indexed: 31, embedded: 0, pendingEmbeddings: 0 });
      expect(await catalogue()).toEqual(before);
      const search = createSearch(pool, async (batch) => batch.map(vector));
      const ink = {
        kind: 'session' as const,
        eventId: 'demo-event-autumn-2026',
        sessionId: 'demo-session-autumn-ink',
      };
      expect(
        await search.retriever.retrieve('保证金', signal, {
          ...ink,
          sessionId: 'demo-session-autumn-jade',
        }),
      ).toEqual([]);
      expect(await search.retriever.retrieve('保证金', signal, ink)).toHaveLength(2);
      const offline = createSearch(pool, async () => {
        throw Error('Embedding timeout');
      });
      expect((await offline.retriever.retrieve('代领', signal)).map((c) => c.documentId)).toContain(
        'guardian-collect',
      );
      const faq = await offline.findReviewedFaq(' 第一次参拍需要准备哪些材料？ ', signal);
      expect(faq?.answer).toContain('本人有效身份证件');
      expect(faq?.source.url).toContain('www.cguardian.com/help-center/');
      expect(faq?.source.originalText).toBeUndefined();
      expect(
        await offline.findReviewedFaq('第一次参拍需要准备哪些材料？下周有拍卖吗？', signal),
      ).toBeNull();
      expect(
        (await offline.retriever.retrieve('首次登记', signal)).some(
          (r) => r.documentId === 'guardian-registration',
        ),
      ).toBe(true);
      const located = await search.lots.locate({ itemCode: 8101 }, signal);
      if (located.outcome !== 'selected') throw Error('Lot missing');
      const byAuthor = await search.lots.search(
        { itemCode: located.lot.itemCode, text: located.lot.artistName },
        signal,
      );
      expect(byAuthor.map((row) => row.lotId)).toEqual([located.lot.lotId]);
      expect(
        await search.lots.search(
          { itemCode: located.lot.itemCode, text: '与作者无关的关键字' },
          signal,
        ),
      ).toEqual([]);
      const ref = { lotId: located.lot.lotId, recordVersion: located.lot.recordVersion };
      expect(await search.lots.detail(ref, signal)).toMatchObject({ title: '溪山小景' });
      expect(
        await search.lots.similar({ ...ref, recordVersion: 'a'.repeat(64) }, {}, signal),
      ).toEqual([]);
      const similar = await search.lots.similar(ref, {}, signal);
      expect(similar.length).toBeGreaterThan(0);
      expect(similar.every((lot) => lot.lotId !== ref.lotId)).toBe(true);

      const ready = await app.inject({ url: '/health/ready' });
      expect(ready.statusCode, ready.body).toBe(200);
      const visitor = await app.inject({
        method: 'POST',
        url: '/api/visitor-session',
        payload: {},
        headers: { origin },
      });
      const headers = { origin, cookie: visitor.headers['set-cookie']!.toString().split(';')[0]! };
      const rejected = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers,
        payload: { clientConversationId: randomUUID(), title: 'visitor@example.test' },
      });
      expect(rejected.statusCode).toBe(422);
      expect(rejected.body).not.toContain('visitor@example.test');
      const post = (url: string, payload: Record<string, string>) =>
        app.inject({ method: 'POST', url, headers, payload });
      for (const [content, expected] of [
        ['最近有哪些拍卖会？', '拍卖日程'],
        ['第一次参拍需要准备哪些材料？', '本人有效身份证件'],
        ['现在进行的这场还有哪些拍场？有无书画的拍场推荐', '墨韵清赏'],
        ['上海正在进行的拍卖会还有哪些专场？', '当前没有匹配结果。'],
        ['墨韵清赏专场在哪个厅？保证金是多少？', '2300'],
        ['《溪山小景》画了几尾鱼？', '游鱼四尾'],
        ['委托他人代领拍品需要哪些材料？', '提货授权书'],
      ] as const) {
        const beforeResponse = responseCalls();
        const session = await post('/api/conversations', { clientConversationId: randomUUID() });
        const { data } = createConversationResponseSchema.parse(session.json());
        const path = '/api/conversations/' + data.id;
        const input = { clientMessageId: randomUUID(), content };
        const sent = await post(path + '/messages', input);
        expect(sent.statusCode, sent.body).toBe(202);
        const { runId } = sendMessageResponseSchema.parse(sent.json());
        expect(jobs.size).toBeGreaterThan(0);
        await Promise.all(jobs);
        const current = await app.inject({ url: '/api/runs/' + runId, headers });
        expect(current.json().data.status, JSON.stringify([current.json(), operations])).toBe(
          'completed',
        );
        const stream = await app.inject({ url: '/api/runs/' + runId + '/events', headers });
        expect(stream.headers['content-type']).toContain('text/event-stream');
        expect(stream.body).toContain('run.completed');
        const history = await app.inject({ url: path + '/messages', headers });
        expect(history.body).toContain(expected);
        expect(history.body).not.toContain('"excerpt"');
        expect(stream.body).not.toContain('"excerpt"');
        expect(history.body).not.toContain('auction.example.com');
        if (
          content.includes('有无书画') ||
          content.includes('保证金是多少') ||
          content.includes('委托他人代领')
        ) {
          expect(responseCalls() - beforeResponse).toBe(1);
          expect(operations).toContain('research_check');
          expect(stream.body).not.toContain('answer.preview');
        }
        if (content.includes('有无书画')) {
          const answer = history.json().data.at(-1).content;
          expect(answer).toContain('北京');
          expect(answer.match(/墨韵清赏/g)).toHaveLength(1);
          expect(answer).toContain('玉色流光');
          expect(answer).not.toMatch(/还有哪些|有无|匹配专场|页|已结束/u);
          expect(stream.body).not.toMatch(/还有哪些|有无|匹配专场|第.*页/u);
          expect(stream.body).toContain('墨韵清赏');
          const position =
            answer.split('\n').findIndex((line: string) => line.includes('墨韵清赏')) + 1;
          expect(position).toBeGreaterThan(0);
          const followUp = await post(path + '/messages', {
            clientMessageId: randomUUID(),
            content: '第' + position + '场详情',
          });
          expect(followUp.statusCode).toBe(202);
          await Promise.all(jobs);
          const reply = await app.inject({ url: path + '/messages', headers });
          const detail = reply.json().data.at(-1).content;
          expect(detail).toContain('墨韵清赏');
          expect(detail).toContain('A 厅');
          expect(detail).not.toContain('专场安排');
        }
        if (content === '最近有哪些拍卖会？') {
          expect(history.body).not.toContain('演示历史拍卖会');
          expect(history.body).not.toContain('/events/');
          expect(operations).toEqual([]);
        }
        if (content === '第一次参拍需要准备哪些材料？') {
          const { sources } = history.json().data.at(-1);
          expect(sources).toEqual([
            expect.objectContaining({ url: expect.stringContaining('offlineAuctionGuide') }),
          ]);
          expect(sources[0]).not.toHaveProperty('originalText');
          expect(history.body.match(/本人有效身份证件/gu)).toHaveLength(1);
          expect(operations).toEqual([]);
        }
        const duplicate = await post(path + '/messages', input);
        expect(duplicate.json().duplicate).toBe(true);
        expect(duplicate.json().runId).toBe(runId);
      }
      expect(operations).toEqual(
        expect.arrayContaining([
          'embedding',
          'research_plan',
          'research_select',
          'research_answer',
          'research_check',
        ]),
      );

      // Check what reaches the planner after serialization.
      const newChat = async () => {
        const response = await post('/api/conversations', { clientConversationId: randomUUID() });
        return (
          '/api/conversations/' +
          createConversationResponseSchema.parse(response.json()).data.id +
          '/messages'
        );
      };
      const send = async (path: string, content: string) => {
        const response = await post(path, { clientMessageId: randomUUID(), content });
        expect(response.statusCode, response.body).toBe(202);
        const { runId } = sendMessageResponseSchema.parse(response.json());
        await Promise.all(jobs);
        const run = await app.inject({ url: '/api/runs/' + runId, headers });
        expect(run.json().data.status, run.body).toBe('completed');
        return runId;
      };
      const lastAnswer = async (path: string): Promise<string> => {
        const response = await app.inject({ url: path, headers });
        expect(response.statusCode, response.body).toBe(200);
        const last = response.json().data.at(-1);
        expect(last.role).toBe('assistant');
        return last.content;
      };

      const quote = '仅限测试的原文片段，与问答内容分开保存。';
      await pool.query(
        "UPDATE guardian_demo.search SET payload=jsonb_set(payload,'{originalText}',to_jsonb($1::text)) WHERE kind='guide' AND id='guardian-registration-0'",
        [quote],
      );
      try {
        const path = await newChat();
        await send(path, '第一次参拍需要准备哪些材料？');
        const history = await app.inject({ url: path, headers });
        expect(history.json().data.at(-1).sources).toEqual([
          expect.objectContaining({ originalText: quote }),
        ]);
        expect(history.body).not.toContain('"excerpt"');
      } finally {
        await pool.query(
          "UPDATE guardian_demo.search SET payload=payload-'originalText' WHERE kind='guide' AND id='guardian-registration-0'",
        );
      }

      // Fix just the clock at the end of the porcelain session. Worker heartbeats use real timers.
      const porcelain = await pool.query<{ ends_at: Date }>(
        "SELECT ends_at FROM app.auctions WHERE id='demo-session-autumn-porcelain'",
      );
      vi.useFakeTimers({ toFake: ['Date'], now: porcelain.rows[0]!.ends_at });
      try {
        const path = await newChat();
        const calls = responseCalls();
        const runId = await send(path, '北京的这场还有哪些没结束的拍场，有中国书画的吗');
        const completed = await pool.query(
          "SELECT task_id FROM app.workflow_tasks WHERE run_id=$1 AND status='succeeded' AND plan->>'type'='auction'",
          [runId],
        );
        expect(completed.rows).toHaveLength(2);
        expect(responseCalls() - calls).toBe(1);
        const answer = await lastAnswer(path);
        const lines = answer.split('\n');
        expect(lines).toHaveLength(5);
        expect(lines[1]).toContain('墨韵清赏——中国书画');
        expect(lines[1]).toContain('A 厅');
        expect(lines[1]).toMatch(/10:00.*13:00/u);
        expect(answer).not.toMatch(/器物新赏|已结束|匹配专场|第.*页/u);
        expect(answer).toContain('时代色彩');
        await send(path, '第二场详情');
        const detail = await lastAnswer(path);
        expect(detail).toContain('墨韵清赏');
        expect(detail).toMatch(/10:00.*13:00/u);
        expect(detail).toContain('A 厅');
        expect(detail).not.toContain('专场安排');
      } finally {
        vi.useRealTimers();
      }

      const conditional = await newChat();
      const beforeConditional = responseCalls();
      const resolved = await send(conditional, '墨韵清赏专场的保证金是多少？查不到就帮我预约咨询');
      const skipped = await pool.query(
        "SELECT status FROM app.workflow_tasks WHERE run_id=$1 AND plan->>'type'='consultation'",
        [resolved],
      );
      expect(skipped.rows).toEqual([{ status: 'skipped' }]);
      expect(responseCalls() - beforeConditional).toBe(1);
      expect(await lastAnswer(conditional)).toContain('2300');

      const fallbackChat = await newChat();
      await send(fallbackChat, '我只考虑北京的拍卖会，主要喜欢书画。');
      const beforeFallback = responseCalls();
      malformedResponse = true;
      try {
        await send(fallbackChat, '按我的偏好推荐专场');
      } finally {
        malformedResponse = false;
      }
      expect(responseCalls()).toBeGreaterThan(beforeFallback);
      const facts = await lastAnswer(fallbackChat);
      expect(facts).toContain('北京');
      expect(facts).not.toContain('上海');
      expect(facts).toContain('墨韵清赏');
      expect(facts).not.toContain(opening);

      const plan = async (path: string, question = '有哪些书画专场？') => {
        const start = plans.length;
        await send(path, question);
        expect(plans).toHaveLength(start + 1);
        const request = plans[start]!;
        expect(request.question).toBe(question);
        return request;
      };
      const chat = await newChat();
      const preferences = { city: '北京', category: '瓷器', period: '明清', budgetMax: 100000 };
      const beforeMemory = operations.length;
      await send(chat, '我只考虑北京的拍卖会，预算在十万元以内，主要喜欢明清瓷器。');
      for (const question of [
        '北京最近有哪些拍卖会？',
        '上海的拍卖日程',
        '有哪些正在进行的拍卖会？',
        '有哪些即将开始的拍卖会？',
        '最近有哪些拍卖会？',
      ])
        await send(chat, question);
      expect(operations).toHaveLength(beforeMemory);
      const temporary = await plan(chat, '这次只看上海，有哪些专场？');
      expect(temporary.memory?.preferences).toEqual(preferences);
      expect(temporary.memory?.lastResult).toMatchObject({
        kind: 'events',
        items: expect.arrayContaining([{ title: '嘉德秋季雅集' }, { title: '嘉德冬日艺选' }]),
      });
      expect(temporary.history.length).toBeLessThanOrEqual(8);
      expect(temporary.history).toContainEqual({ role: 'user', content: '最近有哪些拍卖会？' });
      expect(JSON.stringify(temporary.history)).not.toMatch(
        /明清瓷器|十万元|北京时间|艺术中心|收藏空间|\d{2}:\d{2}/u,
      );
      expect((await plan(chat)).memory?.preferences).toEqual(preferences);

      const other = await plan(await newChat());
      expect(other.history).toEqual([]);
      expect(other.memory?.preferences ?? {}).toEqual({});
      expect(other.memory?.lastResult).toBeUndefined();
      await send(chat, '我说错了，改成上海');
      expect((await plan(chat)).memory?.preferences).toEqual({ ...preferences, city: '上海' });
      await send(chat, '清空我的偏好');
      expect((await plan(chat)).memory?.preferences ?? {}).toEqual({});

      const booking = await newChat();
      const started = await post(booking, {
        clientMessageId: randomUUID(),
        content: '我想预约咨询，我的姓名是模拟访客甲',
      });
      expect(started.statusCode, started.body).toBe(202);
      const { runId } = sendMessageResponseSchema.parse(started.json());
      await Promise.all(jobs);
      const waiting = await app.inject({ url: '/api/runs/' + runId, headers });
      expect(waiting.json().data.status, waiting.body).toBe('waiting_input');
      const db = await pool.connect();
      try {
        const snapshot = await readModelHistory(
          db,
          booking.split('/')[3]!,
          100,
          '查询专场',
          new Date(),
        );
        expect(snapshot.history).toEqual([]);
        expect(JSON.stringify(snapshot)).not.toContain('模拟访客甲');
      } finally {
        db.release();
      }

      const expire = await refreshGuides(
        pool,
        async (batch) => batch.map(vector),
        new Date('2027-12-06T00:00:00+08:00'),
      );
      expect(expire.indexed).toBe(8);
      expect(await offline.findReviewedFaq('第一次参拍需要准备哪些材料？', signal)).toBeNull();
      await refreshGuides(pool, async (batch) => batch.map(vector));
      const unsettled = await pool.query(
        'SELECT count(*) AS n FROM guardian_demo.inference_usage WHERE cost_nanos IS NULL',
      );
      expect(Number(unsettled.rows[0].n)).toBe(0);
      await checkConcurrentAdmission(pool);
    } finally {
      await Promise.allSettled(jobs);
      await app.close();
      await pool.end();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
  45000,
);

async function checkConcurrentAdmission(pool: Pool) {
  const boundary = await pool.query(
    `
    SELECT (t AT TIME ZONE $1)::date::text AS day
    FROM (VALUES ('2026-12-31 15:59:59.999+00'::timestamptz),
                 ('2026-12-31 16:00:00+00'::timestamptz)) AS instants(t)
    ORDER BY t`,
    [demoTimeZone],
  );
  expect(boundary.rows).toEqual([{ day: '2026-12-31' }, { day: '2027-01-01' }]);
  const used = async () =>
    Number(
      (
        await pool.query(
          'SELECT coalesce(sum(coalesce(cost_nanos,reserved_nanos)),0) AS n FROM guardian_demo.inference_usage',
        )
      ).rows[0].n,
    );
  const daily = async () => {
    const { rows } = await pool.query(
      "SELECT requests FROM guardian_demo.daily_usage WHERE day=(now() AT TIME ZONE 'Asia/Shanghai')::date",
    );
    return Number(rows[0]?.requests ?? 0);
  };
  const before = await used();
  const initial = await daily();
  const env = {
    DEMO_DAILY_LIMIT: String(initial + 1),
    DEMO_BUDGET_SCOPE: 'eval',
    DEMO_BUDGET_USD: String(before / dollars + 0.05),
  };
  const request = { model: sol, operation: 'concurrency_test', body: {}, maxOutput: 4000 } as const;
  const results = await Promise.allSettled(
    Array.from({ length: 4 }, () => reserveInference(env, request, pool)),
  );
  const allowed = results.filter((r) => r.status === 'fulfilled');
  expect(allowed).toHaveLength(1);
  for (const r of results)
    if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'DEMO_BUDGET_LIMIT' });
  const settle = allowed[0]!.value;
  const reserved = await used();
  expect(reserved).toBeGreaterThan(before);
  await settle(undefined);
  expect(await used()).toBe(reserved);
  await settle({ input_tokens: 100, output_tokens: 1 });
  await settle({ input_tokens: 1, output_tokens: 1 });
  expect(await used()).toBe(before + 210_000);
  expect(await daily()).toBe(initial);

  // Both deployments share the last daily slot, even with a local scope in their env.
  const deployed = { ...env, DEMO_BUDGET_USD: '25', VERCEL_ENV: 'production' };
  const last = await Promise.allSettled(
    ['production', 'preview'].map((VERCEL_ENV) =>
      reserveInference({ ...deployed, VERCEL_ENV }, request, pool),
    ),
  );
  expect(last.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  for (const result of last) {
    if (result.status === 'fulfilled') await result.value({ input_tokens: 100, output_tokens: 1 });
    else expect(result.reason).toMatchObject({ code: 'DEMO_DAILY_LIMIT' });
  }
  expect(await daily()).toBe(initial + 1);
  for (const scope of ['development', 'eval']) {
    const bill = await reserveInference({ ...env, DEMO_BUDGET_SCOPE: scope }, request, pool);
    await bill({ input_tokens: 100, output_tokens: 1 });
  }
  await expect(reserveInference(deployed, request, pool)).rejects.toMatchObject({
    code: 'DEMO_DAILY_LIMIT',
  });
  // A new day cannot resolve an exhausted cumulative budget.
  await expect(
    reserveInference({ ...deployed, DEMO_BUDGET_USD: '0.000001' }, request, pool),
  ).rejects.toMatchObject({
    code: 'DEMO_BUDGET_LIMIT',
  });
  expect(await daily()).toBe(initial + 1);
  expect(await used()).toBe(before + 4 * 210_000);
}
