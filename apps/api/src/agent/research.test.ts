import { describe, expect, it, vi } from 'vitest';
import type { StructuredModel } from '../adapters/deepseek.js';
import { compileResearch, planResearch, researchPlan } from './research-plan.js';
import { research } from './research-worker.js';
import type { ResearchServices } from './research-tools.js';
import type { Goal, Fact } from './research-contract.js';
import { validateReply, writeResearch } from './research-answer.js';
import { domainAnswerSchema } from './protocol.js';

const signal = new AbortController().signal;
const guide: Goal & { policyScope: 'general' } = {
  policyScope: 'general',
  tool: 'guides',
  objective: '了解电话委托的准备工作和审核周期',
  needs: ['需要提交什么材料', '审核需要多久'],
  filters: { channel: 'phone' },
};
const target: Goal = { tool: 'sessions', objective: '定位场次', needs: ['场次'], filters: {} };
const scoped = { ...guide, policyScope: 'scoped' as const, scopeFrom: 1 };

function scripted(...outputs: unknown[]) {
  const calls: { name: string; input: unknown }[] = [];
  const model: StructuredModel = {
    async generate(name, schema, _instructions, input) {
      calls.push({ name, input });
      return schema.parse(outputs.shift());
    },
  };
  return { model, calls };
}

describe('read-only planning', () => {
  it('preserves separate requirements and binds a local rule to the verified upstream task', async () => {
    const { model } = scripted({ goals: [target, scoped] });
    const [first, second] = await planResearch(
      model,
      { runId: 'run', conversationId: 'chat', input: guide.objective, history: [] },
      signal,
      3,
      'dependency',
    );
    expect(second).toMatchObject({
      type: 'knowledge',
      dependsOn: [first!.taskId],
      bindings: [{ fromTask: first!.taskId, as: 'scope', select: 'sessionScopes' }],
      research: { needs: guide.needs, filters: guide.filters },
    });
  });

  it('denies model-supplied writes, opaque IDs, foreign scopes and excess tasks', () => {
    for (const goal of [
      { ...guide, tool: 'submit' },
      { ...target, filters: { sessionId: 'foreign' } },
    ])
      expect(researchPlan.safeParse({ goals: [goal] }).success).toBe(false);
    for (const goals of [[guide, scoped], [scoped], [target, { ...target, scopeFrom: 1 }]])
      expect(() => compileResearch({ goals }, 5, 'dependency')).toThrow();
    expect(() => compileResearch({ goals: [target, scoped] }, 1, 'dependency')).toThrow();
  });
});

const source = {
  id: 'a',
  documentId: 'doc',
  title: '委托',
  version: 'v1',
  url: null,
  excerpt: '请交委托书。',
};
const extra = { ...source, id: 'b', title: '审核', excerpt: '审核需 3 天。' };
const inspect = { action: 'inspect', rows: [], missing: [guide.needs[1]] };
const choose = (rows: number[]) => ({ action: 'finish', rows, missing: [] });
function worker(...steps: unknown[]) {
  const { model, calls } = scripted(...steps);
  const guides = vi.fn(async () => [source, extra]);
  const retrieve = vi.fn(async () => [{ ...source, text: source.excerpt, score: 1 }]);
  const deps: ResearchServices = {
    auctions: {} as ResearchServices['auctions'],
    retriever: { retrieve },
    guides,
    model,
  };
  const task = compileResearch({ goals: [guide] }, 1, 'dependency')[0]!;
  return { deps, task, calls, guides, retrieve };
}

describe('evidence feedback', () => {
  it('shares scope resolution with contextual questions and keeps the two kinds of proof separate through delivery', async () => {
    const { deps, guides } = worker({ specific: [1], incomplete: [1], general: [1] });
    const [prior, bound] = compileResearch({ goals: [target, scoped] }, 2, 'dependency');
    const session = {
      sessionId: 'demo-sale',
      eventId: 'demo-event',
      title: '秋拍专场',
      sourceUrl: null,
    };
    const parent = domainAnswerSchema.parse({
      schemaVersion: 2,
      taskId: prior!.taskId,
      answer: '已定位',
      sources: [],
      outcome: 'answered',
      data: { kind: 'session_list', mode: 'list', sessions: [session], total: 1 },
    });
    const local = { ...extra, text: extra.excerpt, score: 1 };
    deps.retriever = { retrieve: async (_q, _s, scope) => [{ ...local, scope }] };
    const result = domainAnswerSchema.parse(
      await research(deps, bound!, [{ ...parent, question: prior!.question }], { signal }),
    );
    expect(guides).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), guide.filters);
    expect(result).toMatchObject({
      data: { coverage: [{ sourceIds: ['b'] }], generalSourceIds: ['a'] },
      study: {
        facts: [{ fields: { 适用: '秋拍专场' } }, { fields: { 适用: '通用指南' } }],
        stop: 'partial',
      },
    });
    const combined = {
      paragraphs: [
        {
          text: '该场准备委托书，审核需 3 天。',
          needs: [1, 2],
          evidence: [1, 2],
          uncertain: false,
        },
      ],
    };
    const valid = {
      paragraphs: [
        {
          text: '本场审核需 3 天，未查到本场单列的材料清单。',
          needs: [2],
          evidence: [1],
          uncertain: true,
        },
        { text: '请准备委托书。', needs: [1], evidence: [2], uncertain: false },
      ],
    };
    const writer = scripted(combined, valid, { issues: [] });
    const final = await writeResearch(
      writer.model,
      { question: guide.objective, results: [result] },
      { signal },
      result,
    );
    expect(writer.calls.map((c) => c.name)).toEqual([
      'research_answer',
      'research_answer',
      'research_check',
    ]);
    expect(final.answer).toContain('通用指南');
    expect(final.answer).toContain('本场审核需 3 天');
    expect(final.sources.map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('inspects a larger candidate set once and cites only selected documents', async () => {
    const { deps, task, calls, guides } = worker(inspect, choose([2, 2, 1]));
    const answer = await research(deps, task, [], { signal });
    expect(guides).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), guide.filters);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input).toMatchObject({
      candidates: [{ title: source.title }, { title: extra.title }],
    });
    expect(answer.sources).toEqual([extra, source]);
    expect(answer.study).toMatchObject({ rounds: 2, stop: 'sufficient', gaps: [] });
  });

  it('prefetches a full page once and keeps ranked hits if the optional index is offline', async () => {
    for (const offline of [false, true]) {
      const { deps, task, calls, guides, retrieve } = worker(choose([offline ? 1 : 11]));
      retrieve.mockResolvedValue(
        Array.from({ length: 10 }, (_, i) => ({
          ...source,
          id: 'hit' + i,
          text: source.excerpt,
          score: 1,
        })),
      );
      if (offline) guides.mockRejectedValueOnce(new Error('Index offline'));
      const answer = await research(deps, task, [], { signal });
      expect(answer.study).toMatchObject({ rounds: 1, stop: 'sufficient' });
      expect(answer.sources[0]?.id).toBe(offline ? 'hit0' : 'a');
      expect(calls).toHaveLength(1);
      expect(guides).toHaveBeenCalledTimes(1);
    }
  });
  it('does not convert an unresolved session into a general guide lookup', async () => {
    const { deps, retrieve, guides } = worker();
    const [prior, bound] = compileResearch({ goals: [target, scoped] }, 2, 'dependency');
    const empty = domainAnswerSchema.parse({
      schemaVersion: 2,
      taskId: prior!.taskId,
      answer: '无匹配',
      sources: [],
      outcome: 'no_match',
      data: { kind: 'session_list', mode: 'list', sessions: [], total: 0 },
    });
    const answer = await research(deps, bound!, [{ ...empty, question: prior!.question }], {
      signal,
    });
    expect(answer.sources).toEqual([]);
    expect(retrieve).not.toHaveBeenCalled();
    expect(guides).not.toHaveBeenCalled();
  });

  it('stops when there is insufficient time and never accepts an invalid document index', async () => {
    const short = worker(inspect);
    const stopped = await research(short.deps, short.task, [], {
      signal,
      responseDeadlineAt: Date.now() + 1000,
    });
    expect(stopped.study).toMatchObject({ stop: 'budget', facts: [] });
    expect(short.calls).toHaveLength(0);
    expect(short.guides).not.toHaveBeenCalled();
    const bad = worker(choose([99]));
    const answer = await research(bad.deps, bad.task, [], { signal });
    expect(answer.sources).toEqual([]);
    expect(answer.study?.facts).toEqual([]);
  });
});

const facts: Fact[] = [source, extra].map((s) => ({
  kind: 'guide',
  title: s.title,
  sourceId: s.id,
  fields: { 资料: s.excerpt },
}));
const base = { answer: '请交委托书。审核需 3 天。', sources: [source, extra] };
const result = domainAnswerSchema.parse({
  ...base,
  schemaVersion: 2,
  taskId: 'rules',
  outcome: 'answered',
  data: { kind: 'policy', coverage: [] },
  study: {
    objective: guide.objective,
    needs: guide.needs,
    rounds: 1,
    stop: 'sufficient',
    facts,
    gaps: [],
  },
});
const draft = { question: guide.objective, results: [result] };
const paragraph = {
  text: '请准备委托书，审核需 3 天。',
  needs: [1, 2],
  evidence: [1, 2],
  uncertain: false,
};
const reply = { paragraphs: [paragraph] };
const failed = { issues: ['未说明材料要求'] };

describe('grounded delivery', () => {
  it('checks each need and numbers against the cited evidence only', () => {
    expect(validateReply(reply, guide.needs, facts)).toBeNull();
    for (const change of [
      { needs: [1] },
      { evidence: [1] },
      { evidence: [4] },
      { text: '审核需 88 天。' },
    ])
      expect(
        validateReply({ paragraphs: [{ ...paragraph, ...change }] }, guide.needs, facts),
      ).toBeTruthy();
  });

  it('repairs a rejected draft once and checks the revision before release', async () => {
    const incomplete = { paragraphs: [{ ...paragraph, text: '审核需 3 天。' }] };
    const { model, calls } = scripted(incomplete, failed, reply, { issues: [] });
    const answer = await writeResearch(model, draft, { signal }, base);
    expect(answer).toEqual({ answer: paragraph.text, sources: base.sources });
    expect(calls.map((c) => c.name)).toEqual([
      'research_answer',
      'research_check',
      'research_answer',
      'research_check',
    ]);
    expect(calls[2]!.input).toMatchObject({ correction: failed });
  });

  it('never publishes a twice-rejected draft or retries after cancellation', async () => {
    const { model, calls } = scripted(reply, failed, reply, failed);
    expect(await writeResearch(model, draft, { signal }, base)).toEqual(base);
    expect(calls).toHaveLength(4);
    await expect(
      writeResearch(model, draft, { signal: AbortSignal.abort() }, base),
    ).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
    expect(calls).toHaveLength(4);
  });
});
