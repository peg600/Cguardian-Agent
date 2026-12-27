import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const secret = () => randomBytes(32).toString('hex');
const template = await readFile(new URL('../.env.self-hosted.example', import.meta.url), 'utf8');
const password = secret();
const db = new URL('postgresql://127.0.0.1:5433/auction_agent');
db.username = 'postgres';
db.password = password;
const settings = {
  POSTGRES_PASSWORD: password,
  SESSION_SECRET: secret(),
  DATABASE_URL: db.href,
  CHECKPOINT_DATABASE_URL: db.href,
  ELASTIC_PASSWORD: secret(),
};
const config = template.replace(/^([A-Z_]+)=$/gm, (line, name) =>
  Object.hasOwn(settings, name) ? name + '=' + settings[name] : line,
);
try {
  await writeFile(new URL('../.env', import.meta.url), config, { flag: 'wx', mode: 0o600 });
  console.info('本机配置已创建。按需设置模型密钥，请勿分享 .env 文件。');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.error('已存在 .env，未覆盖任何配置。');
  process.exitCode = 1;
}
