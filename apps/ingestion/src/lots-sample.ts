import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { type LotDocument, lotRowSchema } from '@auction/contracts';
import { stageLots } from './lots.js';

async function load(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL('../../../' + path, import.meta.url), 'utf8'));
}

// The committed fixture contains five synthetic catalogue records with annotated evidence.
export async function autumnSample() {
  const rows = z
    .array(lotRowSchema)
    .length(5)
    .parse(await load('examples/catalogue/lots.json'));
  const sessions = z
    .array(z.object({ id: z.string(), category: z.string() }))
    .parse(await load('examples/catalogue/sessions.json'));
  const parents = new Map(
    sessions
      .filter((s) => s.category === 'painting')
      .map((s) => [s.id, s.id.split('-').slice(0, 3).join('-')]),
  );
  return { rows, parents };
}

async function run() {
  if (process.argv.length !== 2) throw new Error('No custom target permitted');
  const { rows, parents } = await autumnSample();
  const entries = new Map<string, LotDocument>();
  const pass = () =>
    stageLots(
      rows,
      parents,
      {
        async get(_index, key) {
          return entries.get(key) ?? null;
        },
        async put(_index, key, doc) {
          entries.set(key, doc);
        },
      },
      new AbortController().signal,
    );
  const first = await pass(),
    second = await pass();
  const failures = first.filter((r) => r.status !== 'staged');
  const unchanged = second.filter((r) => r.status === 'unchanged').length;
  console.log(
    JSON.stringify({
      mode: 'memory',
      rows: rows.length,
      staged: entries.size,
      unchanged,
      failures,
    }),
  );
  if (failures.length || unchanged !== rows.length) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch(() => {
    console.error('拍品样本校验失败。请检查仓库内固定样本与拍场目录。');
    process.exitCode = 1;
  });
}
