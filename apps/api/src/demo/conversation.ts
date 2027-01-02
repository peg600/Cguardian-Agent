import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { visibleReferences, type AnswerSource } from '@auction/contracts';
import { createCheckpointedEngine } from '../agent/engine.js';
import { consultationReference } from '../agent/continuation.js';
import { customerResponse } from '../agent/customer-response.js';
import { compactCatalogue } from '../agent/catalogue-memory.js';
import { recentTurns, type ConversationMemory } from '../agent/conversation-memory.js';
import { updatePreferences } from '../agent/preferences.js';
import type { AgentAnswer, RunInput } from '../agent/ports.js';
import type { StructuredModel } from '../adapters/deepseek.js';
import { createMemoryForms } from './memory.js';
import { localCatalogue, localLots, localRetriever, sessionNames as names } from './catalogue.js';
import { localFaq } from './guides.js';
import { localModel } from './adapter.js';
import { redactContacts } from '../tools/contact-text.js';

// This view has no external catalogue links. Apply the same rule to interrupt prompts.
function displayText(value: string) {
  return value
    .replace(/(?:[ \t]*(?:目录[：:]?|·)[ \t]*)?\/(?:sessions|events)\/[a-z0-9-]+/gu, '')
    .replace(/https:\/\/auction\.example\.com\/\S+/gu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

const version = z.int().positive();
const sessionId = z.uuid();
export const requestSchema = z.union([
  z.strictObject({ sessionId: sessionId.optional(), text: z.string().trim().min(1).max(1000) }),
  z.strictObject({
    sessionId,
    version,
    action: z.literal('prepare'),
    fields: z.strictObject({
      name: z.string().trim().min(1).max(40),
      question: z.string().trim().min(1).max(300),
      auctionSessionId: z.string().min(1).max(100),
      consent: z.literal(true),
    }),
  }),
  z.strictObject({ sessionId, version, action: z.enum(['confirm', 'cancel']) }),
]);
type Request = z.infer<typeof requestSchema>;
type Pending = {
  input: RunInput;
  forms: ReturnType<typeof createMemoryForms>;
  checkpointer: MemorySaver;
  interruptId: string;
};
export class DemoError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class Conversation {
  readonly id = randomUUID();
  busy = false;
  touched = Date.now();
  private pending?: Pending | undefined;
  // The public revision stays monotonic even when a fresh graph starts at version one.
  private revision = 0;
  private scope = '';
  private lastList = '';
  private history: RunInput['history'] = [];
  private memory: ConversationMemory = { preferences: {} };
  private receipt?: { version: number; answer: string };
  constructor(
    private readonly catalogue: ReturnType<typeof localCatalogue>,
    private readonly provider: StructuredModel = localModel,
  ) {}

  async turn(request: Request) {
    if (this.busy) throw new DemoError(409, '上一条消息仍在处理，请稍后再试。');
    this.busy = true;
    this.touched = Date.now();
    try {
      return await this.process(request);
    } finally {
      this.busy = false;
    }
  }

  private async process(request: Request) {
    const steps: string[] = [];
    const reply = (answer: string, sources: AnswerSource[] = [], choices?: string[]) => {
      const draft = this.pending?.forms.current();
      const fields = draft?.fields;
      return {
        sessionId: this.id,
        answer: displayText(answer),
        sources: visibleReferences(displayText(answer), sources),
        steps: [...new Set(steps)],
        ...(choices && { choices }),
        ...(fields && {
          form: {
            version: this.revision,
            status: draft!.status,
            name: fields.name ?? '',
            auctionSessionId: fields.auctionSessionId ?? '',
            question: fields.question ?? '',
            consent: fields.consent === true,
          },
        }),
      };
    };
    const signal = AbortSignal.timeout(45000);
    const guide = async (question: string, answer: string, choices: string[]) => {
      const result = await customerResponse(
        this.provider,
        { question, results: [{ answer, sources: [] }] },
        { signal },
      );
      return reply(result.answer, [], choices);
    };
    let active: Pending;
    let run: RunInput;
    let text = '';
    if ('text' in request) {
      text = redactContacts(request.text);
      const selectedId = this.pending?.forms.current()?.fields.auctionSessionId;
      const selected = selectedId
        ? (await this.catalogue.auctions.sessionDetail(selectedId, new Date()))?.data
        : undefined;
      const named = names.filter((k) => text.includes(k));
      const page = /^第\s*([1-9]\d{0,2})\s*页[。？]?$/u.exec(text);
      if (page && this.lastList) text = this.lastList + ' 第' + page[1] + '页';
      // Rebuild only the allowed query filters. Replaying the original message could authorize a second booking.
      else
        this.lastList =
          !named.length && /有哪些|列表|日程/.test(text)
            ? (text.includes('上海') ? '上海' : text.includes('北京') ? '北京' : '') +
              '有哪些' +
              (text.includes('书画') ? '书画' : '') +
              '专场？'
            : '';
      if (named.length > 1) {
        this.scope = '';
        steps.push('专场消歧');
        return guide(
          text,
          '请一次选择一个专场，我会分别核对适用条款。',
          named.map((n) => n + '专场' + (/保证金|押金/.test(text) ? '的保证金是多少？' : '详情')),
        );
      }
      if (named.length === 1) this.scope = this.catalogue.resolveName(named[0]!, text);
      else if (
        /《|有哪些|列表|日程|拍卖会/.test(text) ||
        (text.includes('专场') && !/这个专场|该专场/.test(text))
      )
        this.scope = '';
      if (
        !(selected && consultationReference.test(text)) &&
        !named.length &&
        !text.includes('《') &&
        /保证金|押金|佣金/.test(text)
      ) {
        if (this.scope && /这场|该场|该专场|这个专场|^那?保证金/.test(text))
          text = this.scope + '专场，' + text;
        else {
          steps.push('缺少适用专场');
          return guide(
            text,
            '请先选择专场。不同专场的规定可能不同。',
            ['墨韵清赏', '玉色流光'].map((n) => n + '专场，' + text),
          );
        }
      }
      if (/^(你好|您好|您好呀|帮助|你能做什么)[！!？?。]*$/.test(text)) {
        steps.push('服务指引');
        return guide(text, '您好，我可以帮您查拍品和专场、核对参拍规则，或预约咨询。', [
          '有哪些书画专场？',
          '查询《溪山小景》的拍品详情',
          '预约咨询',
        ]);
      }
      run = {
        runId: randomUUID(),
        conversationId: this.id,
        input: text,
        history: this.history,
        ...(selected && {
          consultationSession: {
            sessionId: selected.id,
            eventId: selected.eventId,
            title: selected.title,
            eventTitle: selected.eventTitle,
          },
        }),
        memory: { ...this.memory, preferences: updatePreferences(this.memory.preferences, text) },
        graphVersion: 'agent-v2',
        executionMode: this.pending ? 'read_only' : 'standard',
      };
      active = {
        input: run,
        forms: createMemoryForms(run.runId, this.id, this.catalogue.sessions),
        checkpointer: new MemorySaver(),
        interruptId: '',
      };
    } else {
      if (request.action === 'confirm' && this.receipt?.version === request.version) {
        steps.push('复用原回执');
        return reply(this.receipt.answer);
      }
      if (!this.pending || request.version !== this.revision)
        throw new DemoError(409, '草稿已更新或关闭，请核对当前预约。');
      active = this.pending;
      if (request.action === 'cancel') {
        this.pending = undefined;
        steps.push('释放草稿');
        return reply('已取消本次预约草稿，您可以继续咨询。');
      }
      const current = active.forms.current()!;
      if (request.action === 'confirm' && current.status !== 'ready')
        throw new DemoError(409, '请先核对预约内容。');
      if (
        request.action === 'prepare' &&
        !this.catalogue.sessions.some((s) => s.id === request.fields.auctionSessionId)
      )
        throw new DemoError(400, '请选择目录中的专场。');
      if (
        request.action === 'prepare' &&
        [request.fields.name, request.fields.question].some((v) => redactContacts(v) !== v)
      )
        throw new DemoError(400, '仅使用示例称呼与问题，请勿填写联系方式。');
      const resume = {
        requestId: randomUUID(),
        interruptId: active.interruptId,
        expectedVersion: current.version,
      };
      // Free text cannot confirm a booking. Never collect a real contact in this profile.
      run = {
        ...active.input,
        resume:
          request.action === 'prepare'
            ? { ...resume, action: 'update', fields: { ...request.fields, contact: '本地访客' } }
            : { ...resume, action: 'confirm', confirmed: true },
      };
      steps.push('恢复预约检查点', request.action === 'confirm' ? '核对版本并提交' : '更新草稿');
    }

    const engine = createCheckpointedEngine({
      model: this.provider,
      auctions: this.catalogue.auctions,
      lots: localLots,
      retriever: localRetriever(steps),
      findReviewedFaq: localFaq,
      checkpointer: active.checkpointer,
    });
    let catalogue: AgentAnswer[] = [];
    const result = await engine.execute(run, {
      onCatalogue: (results) => {
        catalogue = results;
      },
      signal,
      forms: active.forms.runtime,
      emit: async (event) => {
        if (event.type === 'plan.ready')
          steps.push(this.provider === localModel ? '本地规则规划' : '模型规划');
        if (event.type === 'task.started')
          steps.push(
            event.taskType === 'auction'
              ? '核对拍卖目录'
              : event.taskType === 'consultation'
                ? '创建咨询草稿'
                : event.taskType === 'knowledge'
                  ? '检索依据'
                  : '确认需求',
          );
      },
    });
    if ('waiting' in result) {
      this.pending = active;
      active.interruptId = result.waiting.interruptId;
      this.revision++;
      const draft = active.forms.current()!;
      const message =
        draft.status === 'ready'
          ? '请核对预约摘要，确认后生成本地回执。'
          : '请仅使用示例资料，不会实际联系您。';
      const prefix = result.waiting.prompt.replace(/请补充：[^]*$/u, '').trim();
      return reply(
        draft.status === 'ready'
          ? [draft.auctionSessionTitle && `已记录：专场「${draft.auctionSessionTitle}」。`, message]
              .filter(Boolean)
              .join('\n')
          : [prefix, message].filter(Boolean).join('\n\n'),
        result.waiting.sources,
      );
    }
    // The full service uses navigable catalogue links. This isolated preview has no external targets.
    let answer = displayText(result.answer);
    if (!('text' in request)) {
      this.pending = undefined;
      this.receipt = { version: request.version, answer };
    } else {
      if (!steps.length) steps.push('知识问答');
      if (this.pending) steps.push('保留预约草稿');
      if (!answer) answer = '暂未找到可靠依据，请补充专场名称或拍品名称。';
      const now = new Date();
      const summary = catalogue.length
        ? compactCatalogue(result.answer, catalogue, now, now)
        : null;
      this.memory = { ...run.memory! };
      if (summary) this.memory.lastResult = summary.lastResult;
      this.history = [
        ...this.history,
        { role: 'user' as const, content: text },
        { role: 'assistant' as const, content: (summary?.content ?? answer).slice(0, 4000) },
      ].slice(-2 * recentTurns);
    }
    return reply(answer, result.sources);
  }
}
