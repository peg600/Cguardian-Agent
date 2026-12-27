import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createStructuredModel, type StructuredModel } from '../adapters/deepseek.js';
import { AgentError } from '../agent/errors.js';
import type {
  AgentEngine,
  ClaimedRun,
  FormRepository,
  WorkflowRepository,
} from '../agent/ports.js';
import { answerKnowledge, rankEvidence } from '../tools/knowledge.js';
import { reserveInference } from './budget.js';
import { createEmbedder, dimensions } from './embeddings.js';
import { createWorkerGroup } from './workers.js';
import { containsContact, sameDemoDatabase } from './guard.js';
import { configureDemoDatabase } from './env.js';

describe('demo boundaries', () => {
  it('uses the Neon direct URL for locks and preserves an explicit checkpoint URL', () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://demo-pooler.db.example.test/guide',
      DATABASE_URL_UNPOOLED: 'postgres://demo.db.example.test/guide',
    };
    configureDemoDatabase(env);
    expect(sameDemoDatabase(env)).toBe(true);
    expect(env.CHECKPOINT_DATABASE_URL).toBe(env.DATABASE_URL_UNPOOLED);
    env.CHECKPOINT_DATABASE_URL = 'postgres://other.db.example.test/guide';
    configureDemoDatabase(env);
    expect(sameDemoDatabase(env)).toBe(false);
  });
  it('keeps Neon TLS verification and connection options on both clients', () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://sample-pooler.neon.tech/demo?sslmode=require',
      DATABASE_URL_UNPOOLED:
        'postgres://sample.neon.tech/demo?sslmode=require&channel_binding=require',
    };
    configureDemoDatabase(env);
    expect(sameDemoDatabase(env)).toBe(true);
    expect(env.DATABASE_URL).toContain('sslmode=verify-full');
    expect(env.CHECKPOINT_DATABASE_URL).toContain('sslmode=verify-full&channel_binding=require');
  });
  it('requires one endpoint and a direct checkpoint connection', () => {
    const paired = {
      DATABASE_URL: 'postgres://demo-pooler.db.example.test/guide',
      CHECKPOINT_DATABASE_URL: 'postgres://demo.db.example.test/guide',
    };
    expect(sameDemoDatabase(paired)).toBe(true);
    expect(sameDemoDatabase({ ...paired, DATABASE_URL: paired.DATABASE_URL + '2' })).toBe(false);
    expect(sameDemoDatabase({ ...paired, CHECKPOINT_DATABASE_URL: paired.DATABASE_URL })).toBe(
      false,
    );
    expect(sameDemoDatabase({ ...paired, DATABASE_URL: paired.DATABASE_URL + '?host=other' })).toBe(
      false,
    );
  });
  it('keeps detected contact details out of demo messages and form updates', () => {
    expect(containsContact({ content: '墨韵清赏保证金是多少？' })).toBe(false);
    expect(containsContact({ text: '请联系 guest@example.com' })).toBe(false);
    expect(containsContact({ text: '请联系 guest@example.com.invalid' })).toBe(true);
    expect(containsContact({ fields: { contact: 'visitor@example.test' } })).toBe(true);
    expect(containsContact({ fields: { contact: 'guest@example.com' } })).toBe(false);
    expect(containsContact({ content: '电话' + '13' + '0'.repeat(9) })).toBe(true);
  });
});

vi.mock('./budget.js', () => ({ reserveInference: vi.fn(async () => {}) }));

const env = {
  AUCTION_PROFILE: 'vercel',
  OPENAI_API_KEY: 'fixture',
  DEEPSEEK_API_KEY: 'other',
  DEEPSEEK_BASE_URL: 'https://model.example.test',
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function transport(payload: unknown) {
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(payload));
  vi.stubGlobal('fetch', request);
  vi.stubEnv('OPENAI_BASE_URL', 'https://other.example.test');
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Private: fixture');
  return request;
}

function plan(config: NodeJS.ProcessEnv = env) {
  return createStructuredModel(config).generate(
    'customer_plan_v2',
    z.strictObject({ author: z.string(), title: z.string().optional() }),
    '提取查询条件。',
    { question: '云山客的拍品' },
    new AbortController().signal,
  );
}

function completion(result: unknown) {
  return {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(result) }],
      },
    ],
  };
}

describe('OpenAI demo requests', () => {
  it('uses the fixed Responses API without storage or ambient headers', async () => {
    const request = transport(completion({ author: '云山客' }));
    await expect(plan()).resolves.toEqual({ author: '云山客' });
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture');
    expect(new Headers(init?.headers).has('x-private')).toBe(false);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: 'gpt-6.3-astra',
      reasoning: { effort: 'low' },
      service_tier: 'default',
      store: false,
      text: { format: { name: 'customer_plan_v2', type: 'json_schema', strict: false } },
    });
    expect(body.max_output_tokens).toBe(4096);
    expect(reserveInference).toHaveBeenCalledOnce();
  });

  it('enforces local output validation even when the provider accepts optional fields', async () => {
    const request = transport(completion({ author: '云山客', extra: 'untrusted' }));
    await expect(plan()).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
    expect(request).toHaveBeenCalledOnce();
  });

  it('does not reuse a different provider key when the cloud key is missing', async () => {
    const request = transport({});
    await expect(plan({ ...env, OPENAI_API_KEY: '' })).rejects.toMatchObject({
      code: 'MODEL_NOT_CONFIGURED',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('skips billing and network access for empty or cancelled batches', async () => {
    const request = transport({});
    const embed = createEmbedder(env);
    await expect(embed([], new AbortController().signal)).resolves.toEqual([]);
    await expect(embed(['预展'], AbortSignal.abort())).rejects.toMatchObject({
      code: 'RUN_CANCELLED',
    });
    expect(reserveInference).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('orders the entire embedding batch by the returned input index', async () => {
    const first = Array(dimensions).fill(0.1);
    const last = Array(dimensions).fill(0.2);
    const request = transport({
      data: [
        { index: 1, embedding: last },
        { index: 0, embedding: first },
      ],
    });
    const input = ['代领', '预展'];
    await expect(createEmbedder(env)(input, new AbortController().signal)).resolves.toEqual([
      first,
      last,
    ]);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/embeddings');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).has('x-private')).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      input,
      dimensions: 1024,
      model: 'text-embedding-3-small',
      encoding_format: 'float',
    });
    expect(reserveInference).toHaveBeenCalledOnce();
  });

  it.each([
    ['duplicate indices', [0, 0], dimensions],
    ['missing item', [0], dimensions],
    ['wrong dimensions', [0, 1], 4],
  ] as const)('rejects an invalid embedding batch with %s', async (_, indices, length) => {
    const request = transport({
      data: indices.map((index) => ({ index, embedding: Array(length).fill(1) })),
    });
    await expect(
      createEmbedder(env)(['A', 'B'], new AbortController().signal),
    ).rejects.toMatchObject({ code: 'RETRIEVAL_UNAVAILABLE' });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(['DEMO_DAILY_LIMIT', 'DEMO_BUDGET_LIMIT'])(
    'does not contact either paid endpoint after %s',
    async (code) => {
      const request = transport({});
      const blocked = new AgentError(code, '额度不足');
      vi.mocked(reserveInference).mockRejectedValueOnce(blocked).mockRejectedValueOnce(blocked);
      await expect(plan()).rejects.toMatchObject({ code });
      await expect(
        createEmbedder(env)(['预展'], new AbortController().signal),
      ).rejects.toMatchObject({ code });
      expect(request).not.toHaveBeenCalled();
    },
  );
});

describe('GPT ranking', () => {
  const chunks = Array.from({ length: 10 }, (_, i) => ({
    id: 'c' + i,
    title: '提货',
    documentId: 'pickup',
    url: null,
    version: 'v1',
    text: '条款' + i,
    excerpt: '条款' + i,
    score: 1 - i / 10,
  }));
  const ids = chunks.map((c) => c.id).reverse();
  it('uses cited clauses immediately when there is not enough time for layout', async () => {
    vi.stubEnv('AUCTION_PROFILE', 'vercel');
    const generate = vi.fn().mockRejectedValue(Error('layout should be skipped'));
    const retrieve = vi.fn().mockResolvedValue(
      chunks.slice(0, 2).map((chunk, i) => ({
        ...chunk,
        text: i === 0 ? '买受人委托他人代领拍品时须提供提货授权书。' : '代领人还须出示身份证明。',
      })),
    );
    const result = await answerKnowledge(
      '委托他人代领拍品需要哪些材料？',
      [],
      { generate },
      { retrieve },
      new AbortController().signal,
      { reranker: 'gpt', deadlineAt: Date.now() + 5000 },
    );
    expect(generate).not.toHaveBeenCalled();
    expect(result.answer).toContain('提货授权书');
    expect(result.sources.length).toBeGreaterThan(0);
  });
  function rank(
    generate: StructuredModel['generate'],
    signal = new AbortController().signal,
    deadlineAt = Infinity,
  ) {
    return rankEvidence('代领', chunks, { generate }, signal, { reranker: 'gpt', deadlineAt });
  }

  it('uses a full permutation of known IDs, preserving the original evidence', async () => {
    const generate = vi.fn().mockResolvedValue({ ids });
    const result = await rank(generate);
    expect(result).toEqual([...chunks].reverse().slice(0, 5));
    expect(generate).toHaveBeenCalledWith(
      'knowledge_ranking',
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ candidates: chunks.map(({ id, text }) => ({ id, text })) }),
      expect.any(AbortSignal),
      { maxOutputTokens: 400, retryTransient: false },
    );
  });

  it.each([
    ['unknown', ['outside', ...ids.slice(1)]],
    ['duplicate', [ids[1], ...ids.slice(1)]],
    ['missing', ids.slice(1)],
  ])('falls back to retrieval order for %s IDs', async (_, invalid) => {
    await expect(rank(vi.fn().mockResolvedValue({ ids: invalid }))).resolves.toEqual(
      chunks.slice(0, 5),
    );
  });

  it('protects the answer budget and falls back when ranking stalls', async () => {
    vi.useFakeTimers();
    const generate = vi.fn(() => new Promise<never>(() => {}));
    await expect(rank(generate, undefined, Date.now() + 4_000)).resolves.toEqual(
      chunks.slice(0, 5),
    );
    expect(generate).not.toHaveBeenCalled();
    const waiting = rank(generate);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(waiting).resolves.toEqual(chunks.slice(0, 5));
    expect(generate).toHaveBeenCalledOnce();
  });

  it('propagates cancellation instead of serving fallback evidence', async () => {
    const controller = new AbortController();
    const job = rank(
      vi.fn(() => new Promise<never>(() => {})),
      controller.signal,
    );
    controller.abort();
    await expect(job).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
  });
});

function run(index: number): ClaimedRun {
  return {
    runId: 'run-' + index,
    conversationId: 'conversation-' + index,
    leaseToken: 'lease-' + index,
    attempt: 1,
    input: '参拍流程',
    history: [],
    executionMode: 'read_only',
  };
}

function workerFixture(queue: ClaimedRun[], windowMs?: number) {
  const repo: WorkflowRepository = {
    detail: vi.fn(),
    list: vi.fn(),
    snapshot: vi.fn(),
    events: vi.fn(),
    cancel: vi.fn(),
    claim: vi.fn(async () => queue.shift() ?? null),
    expireResponses: vi.fn(),
    heartbeat: vi.fn(),
    append: vi.fn(),
    complete: vi.fn().mockResolvedValue(true),
    fail: vi.fn(),
    close: vi.fn(),
  };
  const engine: AgentEngine = {
    execute: vi.fn().mockResolvedValue({ answer: '示例回答', sources: [] }),
    close: vi.fn(),
  };
  const forms: FormRepository = {
    runtime: vi.fn(),
    draft: vi.fn(),
    resume: vi.fn(),
    pause: vi.fn(),
    close: vi.fn(),
  };
  return { repo, engine, group: createWorkerGroup(repo, engine, forms, 2, windowMs) };
}

describe('request-driven workers', () => {
  it('wakes an idle worker when a new request arrives after the current window', async () => {
    vi.useFakeTimers();
    const queue = [run(1)];
    const { repo, engine, group } = workerFixture(queue, 100);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(engine.execute).mockImplementationOnce(async () => {
      await gate;
      return { answer: '慢任务', sources: [] };
    });
    const first = group.wake();
    await vi.advanceTimersByTimeAsync(101);
    queue.push(run(2));
    const second = group.wake();
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.mocked(repo.complete).mock.calls[0]?.[0]).toBe('run-2');
    } finally {
      release();
      await Promise.all([first, second]);
    }
    expect(repo.complete).toHaveBeenCalledTimes(2);
  });
  it('uses a free worker when a second visitor arrives during a slow run', async () => {
    const queue = [run(1)];
    const { repo, engine, group } = workerFixture(queue);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(engine.execute).mockImplementationOnce(async () => {
      await gate;
      return { answer: '慢任务', sources: [] };
    });
    const pending = group.wake();
    try {
      await vi.waitFor(() => expect(repo.claim).toHaveBeenCalledTimes(2));
      queue.push(run(2));
      group.wake();
      await vi.waitFor(() => expect(repo.complete).toHaveBeenCalledOnce());
      expect(vi.mocked(repo.complete).mock.calls[0]![0]).toBe('run-2');
    } finally {
      release();
      await pending;
    }
  });

  it('drains an empty queue without a permanent polling loop, and wakes for later work', async () => {
    const queue: ClaimedRun[] = [];
    const { repo, group } = workerFixture(queue);
    await group.wake();
    expect(repo.claim).toHaveBeenCalledOnce();
    expect(repo.complete).not.toHaveBeenCalled();
    queue.push(run(1));
    await group.wake();
    expect(repo.complete).toHaveBeenCalledOnce();
    expect(repo.expireResponses).toHaveBeenCalledTimes(2);
  });

  it('runs distinct leases concurrently up to the worker count, then drains queued work once', async () => {
    const { repo, engine, group } = workerFixture([run(1), run(2), run(3)]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(engine.execute).mockImplementation(async () => {
      await gate;
      return { answer: '示例回答', sources: [] };
    });
    const pending = group.wake();
    try {
      await vi.waitFor(() => expect(engine.execute).toHaveBeenCalledTimes(2));
      expect(group.wake()).toBe(pending);
      expect(repo.claim).toHaveBeenCalledTimes(2);
      expect(repo.complete).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
    }
    expect(
      vi
        .mocked(repo.complete)
        .mock.calls.map(([id, lease]) => [id, lease])
        .sort(),
    ).toEqual([
      ['run-1', 'lease-1'],
      ['run-2', 'lease-2'],
      ['run-3', 'lease-3'],
    ]);
    expect(repo.fail).not.toHaveBeenCalled();
  });

  it('rechecks a wake that arrived while an empty claim was in flight', async () => {
    const { repo, group } = workerFixture([run(1)]);
    let release!: (claim: null) => void;
    vi.mocked(repo.claim).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const first = group.wake();
    await vi.waitFor(() => expect(repo.claim).toHaveBeenCalledOnce());
    const next = group.wake();
    release(null);
    await Promise.all([first, next]);
    expect(repo.complete).toHaveBeenCalledOnce();
  });
});
