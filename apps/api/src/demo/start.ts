import { isolateDemo } from './environment.js';

isolateDemo(process.env);
const { demoServer } = await import('./server.js');
const { createStructuredModel, modelKey } = await import('../adapters/deepseek.js');

const online = process.argv.includes('--model');
if (online && !modelKey(process.env))
  throw Error('模型模式需要 OPENAI_API_KEY 或 DEEPSEEK_API_KEY。');
const server = demoServer(online ? createStructuredModel() : undefined);
const url = await server.listen({ host: '127.0.0.1', port: Number(process.env.DEMO_PORT ?? 4173) });
console.info(
  '嘉德智能客服 Agent · ' +
    (online ? '模型规划，合成数据' : '离线模拟，合成数据') +
    '  ' +
    url +
    '/api/demo/info',
);
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => void server.close());
