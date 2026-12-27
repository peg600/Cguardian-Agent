import { buildApp } from '../app.js';
import { createAgentEngine } from '../agent/engine.js';
import { integerSetting } from '../agent/errors.js';
import { createAuctionRepository } from '../repositories/auction-repository.js';
import { createFormRepository } from '../repositories/form-repository.js';
import { createWorkflowRepository } from '../repositories/workflow-repository.js';
import { createConversationEventRepository } from '../repositories/conversation-events.js';
import { createWorkerGroup } from './workers.js';
import { closeBudget } from './budget.js';
import { containsContact, createDemoGuard } from './guard.js';
import { configureDemoDatabase } from './env.js';

export function buildCloudApp(background: (job: Promise<void>) => void) {
  const env = process.env;
  configureDemoDatabase(env);
  env.AUCTION_PROFILE = 'vercel';
  const host =
    env.VERCEL_ENV === 'production'
      ? env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL
      : env.VERCEL_URL;
  if (!env.WEB_ORIGIN && host) env.WEB_ORIGIN = 'https://' + host;
  const guard = createDemoGuard(env);
  const count = integerSetting(env, 'WORKER_CONCURRENCY', 3, 6);
  const auctions = createAuctionRepository();
  const workflows = createWorkflowRepository();
  const forms = createFormRepository();
  const engine = createAgentEngine(auctions, count);
  const workers = createWorkerGroup(workflows, engine, forms, count);
  const events = createConversationEventRepository();
  let nextRecovery = 0;
  function wake() {
    nextRecovery = Date.now() + 5000;
    background(workers.wake());
  }
  const app = buildApp('warn', {
    auctionRepository: auctions,
    workflowRepository: workflows,
    formRepository: forms,
    conversationStreamIdleMs: 12_000,
    conversationEventRepository: {
      ...events,
      async read(...args) {
        const result = await events.read(...args);
        if (result.active && Date.now() >= nextRecovery) wake();
        return result;
      },
      // Transaction-mode pooling cannot retain LISTEN across transactions.
      async subscribe(_id, notify) {
        const timer = setInterval(notify, 800);
        return () => clearInterval(timer);
      },
    },
  });
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.url !== '/health/live' && !(await guard.ready()))
      return reply
        .code(503)
        .send({ error: { code: 'DEMO_DATABASE_UNAVAILABLE', message: '演示数据库未就绪。' } });
  });
  app.addHook('preValidation', async (request, reply) => {
    if (request.method === 'POST' && containsContact(request.body))
      return reply.code(422).send({
        error: {
          code: 'DEMO_CONTACT',
          message: '请勿输入真实联系方式，演示可使用 guest@example.com。',
        },
      });
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const retryWhilePaused =
      reply.statusCode === 200 && request.routeOptions.url?.endsWith('/retry-question');
    if (request.method === 'POST' && (reply.statusCode === 202 || retryWhilePaused)) wake();
    return payload;
  });
  app.addHook('onClose', async () => {
    await Promise.all([engine.close(), closeBudget(), guard.close()]);
  });
  return app;
}
