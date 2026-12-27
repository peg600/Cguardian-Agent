import { readFile } from 'node:fs/promises';
import { planShadow, snapshotPath } from './source-plan.js';
import { applyShadow } from './shadow-store.js';

async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(new URL('../../../' + path, import.meta.url), 'utf8');
  if (raw.length > 1_000_000) throw new Error('Source file too large');
  return JSON.parse(raw);
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && !['--sample', '--apply'].includes(args[0]!))) {
  console.error('Usage: shadow [--sample | --apply]');
  process.exitCode = 1;
} else {
  let stage = '请检查 knowledge/sources.local.json 与嘉德知识快照的一一对应关系及格式。';
  try {
    const { rows, report } = planShadow(
      await readJson(
        args[0] === '--sample' ? 'knowledge/sources.example.json' : 'knowledge/sources.local.json',
      ),
      await readJson(snapshotPath),
      new Date(),
    );
    if (args[0] === '--apply') {
      stage =
        '请检查 AUCTION_E2E_DATABASE_URL、回环地址、auction_e2e_ 库名、迁移及影子记录一致性。';
      const result = await applyShadow(rows, process.env.AUCTION_E2E_DATABASE_URL);
      console.info(JSON.stringify({ mode: 'shadow', ...report, ...result }));
    } else console.info(JSON.stringify({ mode: 'dry-run', ...report }));
  } catch {
    // The manifest, database connection and driver diagnostics are private.
    console.error('来源清单影子比对失败。' + stage);
    process.exitCode = 1;
  }
}
