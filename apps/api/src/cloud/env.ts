import { fileURLToPath } from 'node:url';
import { setGlobalProxyFromEnv } from 'node:http';
import dotenv from 'dotenv';

// Neon supplies a pooled URL for queries and a direct URL for session locks.
// Keep explicit CHECKPOINT_DATABASE_URL settings for existing deployments.
export function configureDemoDatabase(env: NodeJS.ProcessEnv) {
  if (!env.CHECKPOINT_DATABASE_URL?.trim() && env.DATABASE_URL_UNPOOLED?.trim())
    env.CHECKPOINT_DATABASE_URL = env.DATABASE_URL_UNPOOLED.trim();
  // Preserve certificate and hostname verification across pg driver upgrades.
  for (const key of ['DATABASE_URL', 'CHECKPOINT_DATABASE_URL']) {
    const url = URL.parse(env[key] ?? '');
    if (url?.hostname.endsWith('.neon.tech') && url.searchParams.get('sslmode') === 'require') {
      url.searchParams.set('sslmode', 'verify-full');
      env[key] = url.href;
    }
  }
}

export function loadDemoEnv() {
  const root = new URL('../../../../', import.meta.url);
  dotenv.config({
    path: ['.env.local', '.env'].map((name) => fileURLToPath(new URL(name, root))),
    override: false,
    quiet: true,
  });
  configureDemoDatabase(process.env);
  process.env.DEMO_BUDGET_SCOPE ??= 'development';
  const proxy = process.env.DEMO_HTTPS_PROXY?.trim();
  if (proxy && !process.env.VERCEL) {
    const url = URL.parse(proxy);
    if (
      !url ||
      url.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      throw Error('DEMO_HTTPS_PROXY must be a loopback HTTP proxy.');
    setGlobalProxyFromEnv({ HTTPS_PROXY: url.origin, NO_PROXY: 'localhost,127.0.0.1,::1' });
  }
}
