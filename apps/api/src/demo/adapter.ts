import { z } from 'zod';
import { auctionSubjectSchema } from '@auction/contracts';
import { consultationIntent, type FormTask } from '../agent/planner.js';
import type { StructuredModel } from '../adapters/deepseek.js';

import { sessionNames as names } from './catalogue.js';

const filters = {
  q: null,
  city: null,
  category: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};

// Only the structured model port is simulated. The host still checks the plan,
// executes the real domain graphs, binds scope and authorizes any form action.
function propose(text: string) {
  const tasks: FormTask[] = [];
  const name = names.find((s) => text.includes(s));
  const title = /《([^》]{1,80})》/u.exec(text)?.[1];
  const appointment = consultationIntent(text);
  const page = Number(/第\s*(\d{1,3})\s*页/u.exec(text)?.[1] ?? 1);
  const fee = /保证金|押金|佣金/.test(text);
  const pickup = /代领|代取|委托.{0,8}提货/.test(text) && !/哪儿|哪里|地点|地址|几点/.test(text);
  const wantsDetails = /在哪|地址|哪.*厅|几点|时间|位置|日期/.test(text);
  const scope = name || title;
  const parts = text.split(/[？?，,。]/u).filter(Boolean);
  const currentEvent = /进行中?的(?:这场|拍卖会)/u.test(text);
  const remaining = /还[有剩]|剩余|没结束|未结束/u.test(text);
  if (
    !scope &&
    !fee &&
    (currentEvent || remaining) &&
    /拍场|专场/u.test(text) &&
    parts.every((part) => /拍场|专场|书画|瓷器/u.test(part))
  ) {
    for (const [i, question] of parts.entries()) {
      const subject = auctionSubjectSchema.options.find((value) => question.includes(value));
      tasks.push({
        taskId: 'sessions' + i,
        type: 'auction',
        question,
        dependsOn: [],
        visibility: 'user',
        arguments: {
          ...filters,
          intent: 'sessions',
          currentEvent,
          city: text.match(/北京|上海|香港/u)?.[0] ?? null,
          remaining,
          category: question.includes('书画') ? 'painting' : null,
          subject: subject ?? null,
          recommend: question.includes('推荐'),
        },
      });
    }
  } else if (title) {
    tasks.push({
      taskId: 'item',
      type: 'auction',
      dependsOn: [],
      question: '《' + title + '》拍品详情',
      visibility: 'user',
      arguments: { ...filters, lot: { mode: 'detail', title } },
    });
  } else if (
    name ||
    (!fee && !appointmentOnly(text) && /拍场|专场|书画|日程|拍卖会|拍卖厅/.test(text))
  ) {
    tasks.push({
      taskId: 'item',
      type: 'auction',
      dependsOn: [],
      question: name ? name + '专场详情' : '查询拍卖日程',
      visibility: name && fee && !wantsDetails ? 'internal' : 'user',
      arguments: {
        ...filters,
        intent: name ? 'session_detail' : 'sessions',
        q: name ?? null,
        ...(!name && { page }),
        city: text.includes('北京') ? '北京' : text.includes('上海') ? '上海' : null,
        category: !name && text.includes('书画') ? 'painting' : null,
      },
    });
  }
  if (fee && scope)
    tasks.push({
      taskId: 'rules',
      type: 'knowledge',
      dependsOn: ['item'],
      visibility: 'user',
      question: /佣金/.test(text)
        ? '该专场佣金是多少？'
        : /退|多久|几天|何时|什么时候/.test(text)
          ? '该专场保证金如何退还？'
          : '该专场保证金是多少？',
      arguments: filters,
    });
  if (pickup || /什么是预展|什么是拍卖预展|预展是什么/.test(text))
    tasks.push({
      taskId: 'guide',
      type: 'knowledge',
      dependsOn: [],
      visibility: 'user',
      question: pickup ? '委托他人代领拍品需要什么材料？' : '什么是拍卖预展？',
      arguments: filters,
    });
  if (appointment === 'explicit' || (appointment === 'missing_evidence' && fee && scope)) {
    tasks.push({
      taskId: 'booking',
      type: 'consultation',
      dependsOn: appointment === 'missing_evidence' ? ['rules'] : [],
      question: '预约咨询',
      visibility: 'user',
      arguments: filters,
    });
  }
  if (!tasks.length)
    tasks.push({
      taskId: 'clarify',
      type: 'clarify',
      dependsOn: [],
      question: text,
      arguments: filters,
      visibility: 'user',
    });
  return { tasks };
}
function appointmentOnly(text: string) {
  return consultationIntent(text) === 'explicit' && !/在哪|时间|什么|哪些/.test(text);
}

export const localModel: StructuredModel = {
  async generate(name, schema, _system, input, signal) {
    signal.throwIfAborted();

    // Simulate the structured model port in the offline database and browser suites.
    if (name === 'research_plan') {
      const { question, memory } = z
        .object({
          question: z.string(),
          memory: z
            .object({ preferences: z.object({ city: z.string().optional() }).optional() })
            .optional(),
        })
        .parse(input);
      const { tasks } = propose(question);
      const goals = tasks.map((t) => {
        const a = t.arguments;
        const tool = t.type === 'knowledge' ? 'guides' : a.lot ? 'lots' : 'sessions';
        const titleContains = a.lot?.title ?? a.q;
        const city = a.city ?? memory?.preferences?.city;
        return {
          tool,
          objective: t.question,
          needs: [t.question],
          filters: {
            ...(titleContains && { titleContains }),
            ...(city && { city }),
            activeOnly: !titleContains,
            currentEvent: a.currentEvent ?? false,
          },
          ...(t.type === 'knowledge' &&
            (t.dependsOn.length
              ? { policyScope: 'scoped', scopeFrom: 1 }
              : { policyScope: 'general' })),
        };
      });
      return schema.parse({ goals });
    }
    if (name === 'research_select') {
      const { goal, followUp, candidates } = z
        .object({
          goal: z.object({ tool: z.string() }),
          followUp: z.string().nullable(),
          candidates: z.array(z.object({ row: z.number() })),
        })
        .parse(input);
      return schema.parse({
        action: goal.tool === 'lots' && followUp ? 'inspect' : 'finish',
        rows: candidates.slice(0, 5).map((c) => c.row),
        missing: [],
      });
    }
    if (name === 'research_answer') {
      const { needs, facts } = z
        .object({
          needs: z.array(z.object({ id: z.number() })),
          facts: z.array(
            z.object({
              id: z.number(),
              title: z.string(),
              fields: z.record(z.string(), z.string()),
            }),
          ),
        })
        .parse(input);
      const lines = [
        ...new Set(facts.map(({ title, fields }) => [title, ...Object.values(fields)].join(' · '))),
      ];
      return schema.parse({
        paragraphs: [
          {
            text: lines.join('\n') || '当前没有匹配结果。',
            needs: needs.map((n) => n.id),
            evidence: facts.map((f) => f.id),
            uncertain: !facts.length,
          },
        ],
      });
    }
    if (name === 'research_check') return schema.parse({ issues: [] });
    if (name === 'customer_plan_v2' || name === 'customer_plan') {
      const { question } = z.object({ question: z.string() }).parse(input);
      return schema.parse(propose(question));
    }
    if (name === 'customer_response') {
      const { facts, blocks, evidence } = z
        .object({
          facts: z.record(z.string(), z.string()),
          blocks: z.array(z.object({ slot: z.string() })),
          evidence: z.array(z.object({ index: z.number() })),
        })
        .parse(input);
      return schema.parse({
        paragraphs: [
          ...(facts.overview ? ['{{overview}}。'] : []),
          ...blocks.map((b) => b.slot),
          ...(facts.match ? ['{{match}}。'] : []),
        ],
        covered: evidence.map((e) => e.index),
      });
    }
    if (name === 'consultation_fields') return schema.parse({});
    if (name === 'grounded_answer' || name === 'grounded_answer_fast') {
      const { evidence } = z
        .object({ evidence: z.array(z.object({ text: z.string(), id: z.string() })).min(1) })
        .parse(input);
      return schema.parse({ answer: evidence[0]!.text, citationIds: [evidence[0]!.id] });
    }
    throw Error('Unsupported local model operation');
  },
};
