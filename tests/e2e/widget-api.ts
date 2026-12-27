import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ConversationEvent,
  ConversationMessage,
  FormDraft,
  WorkflowRun,
} from '../../packages/contracts/src/index.js';

const now = () => new Date().toISOString();

// Only the visitor, conversation and read-only draft paths used by these tests are accepted.
export class WidgetApi {
  readonly calls: string[] = [];
  readonly violations: string[] = [];
  readonly conversations: string[] = [];
  readonly cursors: number[] = [];
  private id = '';
  private stream?: ServerResponse;
  private cursor = 0;
  private messages: ConversationMessage[] = [];
  private runs: WorkflowRun[] = [];
  private draft: FormDraft | undefined;

  get connected() {
    return !!this.stream && !this.stream.destroyed;
  }
  get sent() {
    return this.messages.filter((m) => m.role === 'user').map((m) => m.content);
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    const route = req.method + ' ' + url.pathname;
    this.calls.push(route);
    const events = url.pathname.endsWith('/events');
    if (
      req.headers['x-widget-host'] !== 'fixture' ||
      req.headers.accept !== (events ? 'text/event-stream' : 'application/json') ||
      (req.method === 'POST' && req.headers['content-type'] !== 'application/json')
    ) {
      this.violations.push('请求头不匹配 ' + route);
    }
    const reply = (body: object) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    let body = '';
    for await (const chunk of req) body += chunk;
    if (route === 'POST /api/visitor-session') {
      return reply({ data: { expiresAt: new Date(Date.now() + 3600000).toISOString() } });
    }
    if (route === 'POST /api/conversations') {
      this.conversations.push(JSON.parse(body).clientConversationId);
      this.cursor = 0;
      this.draft = undefined;
      this.messages = [];
      this.runs = [];
      this.id = randomUUID();
      return reply({
        data: { id: this.id, title: '新会话', createdAt: now(), updatedAt: now(), messageCount: 0 },
        duplicate: false,
      });
    }
    const base = '/api/conversations/' + this.id;
    if (route === 'GET ' + base + '/runs')
      return reply({ data: this.runs, previews: [], eventCursor: this.cursor });
    if (route === 'GET ' + base + '/events') {
      const after = url.searchParams.get('after');
      if (after !== String(this.cursor) || req.headers['last-event-id'] !== after)
        this.violations.push('SSE 游标不匹配');
      this.cursors.push(Number(after));
      this.stream = res;
      return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': connected\n\n');
    }
    if (route === 'POST ' + base + '/messages') {
      const { clientMessageId, content } = JSON.parse(body);
      const runId = randomUUID();
      const data: ConversationMessage = {
        id: randomUUID(),
        conversationId: this.id,
        clientMessageId,
        role: 'user',
        content,
        createdAt: now(),
        sequence: this.messages.length + 1,
        runId,
        sources: [],
      };
      this.messages.push(data);
      this.runs.unshift({
        id: runId,
        conversationId: this.id,
        userMessageId: data.id,
        status: 'running',
        createdAt: now(),
        updatedAt: now(),
        errorCode: null,
        errorMessage: null,
        interruptId: null,
        formDraftId: null,
        lastEventSequence: 0,
      });
      return reply({ data, duplicate: false, processing: 'queued', runId });
    }
    if (route === 'GET ' + base + '/messages')
      return reply({ data: this.messages, nextBeforeSequence: null, hasMore: false });
    if (route === 'GET ' + base + '/clarifications') return reply({ data: [] });
    if (route === 'GET /api/auction-sessions')
      return reply({
        data: [],
        total: 0,
        page: 1,
        pageSize: 50,
        meta: { isDemo: true, asOf: now() },
      });
    if (this.draft && route === 'GET /api/runs/' + this.draft.runId + '/form')
      return reply({ data: this.draft });
    const run = this.runs.find((r) => route === 'GET /api/runs/' + r.id);
    if (run) return reply({ data: run });
    this.violations.push('未预期的请求 ' + route);
    res.writeHead(404).end();
  }

  disconnect() {
    this.stream?.end();
  }

  event(type: ConversationEvent['type'], message: string | null = null) {
    const run = this.runs[0];
    if (!run || !this.stream) throw new Error('Expected an active conversation');
    const event: ConversationEvent = {
      id: randomUUID(),
      runId: run.id,
      userMessageId: run.userMessageId,
      taskId: null,
      type,
      message,
      seq: ++run.lastEventSequence,
      conversationSeq: ++this.cursor,
      createdAt: now(),
    };
    this.stream.write(`id: ${this.cursor}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`);
  }

  waitForAppointment(stage: 'collecting' | 'review' | 'ready' = 'collecting') {
    const run = this.runs[0]!;
    run.status = 'waiting_input';
    run.interruptId = 'appointment';
    run.formDraftId = randomUUID();
    this.draft = {
      id: run.formDraftId,
      runId: run.id,
      conversationId: this.id,
      status: 'collecting',
      fields: {
        name: '访客甲',
        contact: null,
        auctionSessionId: null,
        question: '核对竞买保证金',
        consent: null,
      },
      version: 1,
      confirmedVersion: null,
      missing: ['contact', 'auctionSessionId', 'consent'],
      receipt: null,
      updatedAt: now(),
    };
    if (stage !== 'collecting') {
      this.draft.fields.contact = 'guest@example.com';
      this.draft.fields.auctionSessionId = 'demo-session-autumn-ink';
      this.draft.missing = ['consent'];
      if (stage === 'ready') {
        this.draft.fields.consent = true;
        this.draft.missing = [];
        this.draft.status = 'ready';
      }
    }
    this.event('run.waiting_input');
  }

  finishSideQuestion() {
    const run = this.runs[0]!;
    const content = '请携带提货授权书。';
    this.event('answer.delta', content);
    run.status = 'completed';
    this.messages.push({
      id: randomUUID(),
      conversationId: this.id,
      clientMessageId: null,
      runId: run.id,
      role: 'assistant',
      content,
      isFinalAnswer: true,
      createdAt: now(),
      sequence: this.messages.length + 1,
      sources: [
        {
          id: 'entry',
          documentId: 'pickup',
          title: '提货说明',
          version: 'v1',
          url: null,
          excerpt: '委托他人代领需提供签署的提货授权书。',
        },
      ],
    });
    this.event('run.completed');
  }
}
