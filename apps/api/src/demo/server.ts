import { z } from 'zod';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { localCatalogue } from './catalogue.js';
import { Conversation, DemoError, requestSchema } from './conversation.js';
import type { StructuredModel } from '../adapters/deepseek.js';

export function demoServer(model?: StructuredModel) {
  const app = Fastify({ logger: false, bodyLimit: 8192 });
  const data = localCatalogue();
  const chats = new Map<string, Conversation>();

  app.addHook('onRequest', async (request, reply) => {
    const { origin, host } = request.headers;
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'no-store')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
      );
    if (
      !host ||
      !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ||
      (origin && origin !== 'http://' + host)
    )
      return reply.code(403).send({ message: '只允许本机同源访问。' });
  });
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error instanceof DemoError)
      return reply.code(error.status).send({ message: error.message });
    if (error.statusCode === 429)
      return reply.code(429).send({ message: '请求过于频繁，请稍后重试。' });
    if (error.statusCode && error.statusCode < 500)
      return reply.code(400).send({ message: '请检查提交格式。' });
    return reply.code(503).send({ message: '服务暂不可用，请稍后重试。' });
  });
  app.get('/api/demo/info', async () => ({
    mode: model ? 'model' : 'local',
    sessions: data.sessions,
  }));
  const expire = () => {
    for (const [id, chat] of chats)
      if (!chat.busy && Date.now() - chat.touched > 1_800_000) chats.delete(id);
  };
  const timer = setInterval(expire, 60_000).unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    chats.clear();
  });
  app.post('/api/demo/close', async (request) => {
    const parsed = z.strictObject({ sessionId: z.uuid() }).safeParse(request.body);
    if (!parsed.success) throw new DemoError(400, '无效的会话。');
    if (chats.get(parsed.data.sessionId)?.busy) throw new DemoError(409, '上一条消息仍在处理。');
    chats.delete(parsed.data.sessionId);
    return { closed: true };
  });
  // Install the rate-limit hook before attaching turn routes, excluding static assets.
  app.register(async (api) => {
    await api.register(rateLimit, { max: model ? 12 : 90, timeWindow: '1 minute' });
    api.post('/api/demo/turn', async (request) => {
      const input = requestSchema.safeParse(request.body);
      if (!input.success) throw new DemoError(400, '请检查输入、预约内容和同意选项。');
      expire();
      const id = input.data.sessionId;
      if (!id && chats.size >= 64) throw new DemoError(429, '会话已满，请稍后再试。');
      const chat = id ? chats.get(id) : new Conversation(data, model);
      if (!chat) throw new DemoError(410, '会话已失效，请新建会话。');
      chats.set(chat.id, chat);
      try {
        return await chat.turn(input.data);
      } catch (error) {
        if (!id) chats.delete(chat.id);
        throw error;
      }
    });
  });
  return app;
}
