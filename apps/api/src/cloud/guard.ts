import { createLazyPool } from '../db/pool.js';
import { redactContacts } from '../tools/contact-text.js';

export function sameDemoDatabase(env: NodeJS.ProcessEnv) {
  const direct = URL.parse(env.CHECKPOINT_DATABASE_URL ?? '');
  const business = URL.parse(env.DATABASE_URL ?? '');
  if (!direct || !business) return false;
  for (const url of [direct, business]) {
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !url.pathname.slice(1) ||
      ['host', 'hostaddr', 'database', 'dbname', 'port'].some((key) => url.searchParams.has(key))
    )
      return false;
  }
  return (
    !direct.hostname.includes('-pooler.') &&
    business.hostname.replace('-pooler.', '.') === direct.hostname &&
    (business.port || '5432') === (direct.port || '5432') &&
    business.pathname === direct.pathname
  );
}

export function createDemoGuard(env: NodeJS.ProcessEnv) {
  const db = createLazyPool(() => env.DATABASE_URL, { max: 1 });
  let checked: Promise<boolean> | undefined;
  async function verify() {
    if (!sameDemoDatabase(env)) return false;
    const result = await db.get().query(`
      SELECT to_regclass('guardian_demo.installation') IS NOT NULL
        AND to_regclass('guardian_demo.inference_usage') IS NOT NULL
        AND EXISTS (SELECT 1 FROM guardian_demo.search WHERE kind='guide')
        AND NOT EXISTS (SELECT 1 FROM app.auction_events WHERE NOT is_demo)
        AND NOT EXISTS (SELECT 1 FROM app.auctions WHERE NOT is_demo) AS ok`);
    return result.rows[0]?.ok === true;
  }
  return {
    async ready() {
      checked ??= verify().catch(() => false);
      const valid = await checked;
      if (!valid) checked = undefined;
      return valid;
    },
    close: db.close,
  };
}

// Examine only free text. Request IDs and sequence numbers can look like phone numbers.
export function containsContact(body: unknown) {
  if (!body || typeof body !== 'object') return false;
  const { title, content, text, fields } = body as Record<string, unknown>;
  const patch = fields && typeof fields === 'object' ? (fields as Record<string, unknown>) : {};
  const demoEmail = 'guest@example.com';
  if (typeof patch.contact === 'string' && patch.contact.trim().toLowerCase() !== demoEmail)
    return true;
  return [title, content, text, patch.name, patch.question].some((value) => {
    if (typeof value !== 'string') return false;
    const sample = value
      .normalize('NFKC')
      .replace(/(?<![\w.+-])guest@example\.com(?![\w.-])/giu, '');
    return redactContacts(sample) !== sample;
  });
}
