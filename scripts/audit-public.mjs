import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The release contains source and reviewed fixtures only. Never follow links into
// developer directories. Never echo a matched value, even when running in CI.
const root = fileURLToPath(new URL('../', import.meta.url));
const skip = new Set([
  '.git',
  '.vercel',
  '.neon',
  'node_modules',
  'dist',
  'test-results',
  'playwright-report',
  'coverage',
  '.local',
  '.data',
  'data',
  'backups',
]);
const ignoredFiles = new Set(['knowledge/sources.local.json', '.DS_Store']);
const safeTrees = new Set([
  'api',
  'demo-web',
  'apps',
  'packages',
  'docs',
  'evals',
  'examples',
  'scripts',
  'infra',
  'knowledge',
  'tests',
]);
// Binary assets are approved by exact path and digest, never by extension.
const images = new Map([
  [
    'demo-web/assets/guardian-art-center.webp',
    '13a02776f1c3876145a8a72574acdc632ac7f1dc76675b12a947b405091a2f5f',
  ],
  [
    'demo-web/assets/china-guardian.png',
    'b27a62462f9d8902399b02d7f55706c7b1b3709f0399dfededf4bad0afcb0640',
  ],
]);
const extensions = /\.(?:ts|js|mjs|css|vue|html|json|sql|yaml|md|py|svg|ocr)$/u;
const envTemplates = new Set(['.env.example', '.env.self-hosted.example']);
const plainNames = new Set([
  'Dockerfile',
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.prettierignore',
  '.dockerignore',
  ...envTemplates,
]);
const rules = [
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/u],
  [
    'credential',
    /\b(?:sk-(?:proj-)?[a-zA-Z0-9_-]{20,}|gh[pousr]_[a-zA-Z0-9]{25,}|github_pat_[\w]{30,}|AKIA[A-Z0-9]{16}|xox[bpa]-[\w-]{15,})\b/u,
  ],
  ['bearer', /\bBearer\s+[A-Za-z0-9_-]{20,}(?:\.[\w-]+){0,2}/iu],
  ['url-userinfo', /\b(?:https?|postgres(?:ql)?|redis|amqps?):\/\/[^/\s:@]+:[^/@\s$]+@/iu],
  [
    'secret-setting',
    /^\s*(?:[\w-]+_)?(?:PASSWORD|PRIVATE_KEY|API_KEY|SECRET|ACCESS_TOKEN)\s*=\s*["']?[A-Za-z0-9_-]{8,}/iu,
  ],
  ['local-path', /(?:[A-Za-z]:[\\/](?:Users|Projects|Work|src)[\\/]|\/(?:home|Users)\/[^/\s]+\/)/u],
  ['phone', /(?<![\w-])(?:\+?86[- ]?)?1[3-9]\d{9}(?![\w-])/u],
  [
    'email',
    /[A-Za-z0-9._%+-]+@(?!(?:[\w-]+\.)*example\.(?:com|net|org|test)\b|[\w.-]+\.(?:test|invalid|example)\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/iu,
  ],
];
const files = [];
const errors = [];
function visit(directory = '') {
  for (const ent of readdirSync(join(root, directory), { withFileTypes: true })) {
    const rel = directory ? directory + '/' + ent.name : ent.name;
    if (
      skip.has(ent.name) ||
      rel === 'evals/reports' ||
      ignoredFiles.has(rel) ||
      /\.(?:log|tsbuildinfo)$/.test(rel)
    )
      continue;
    if (!envTemplates.has(rel) && /^\.env(?:\.|$)/.test(ent.name)) continue;
    if (ent.isSymbolicLink()) {
      errors.push(rel + ' link');
      continue;
    }
    if (ent.isDirectory()) {
      if (!directory && !safeTrees.has(ent.name)) errors.push(rel + ' unreviewed directory');
      else visit(rel);
      continue;
    }
    if (ent.isFile() && images.has(rel)) {
      const digest = createHash('sha256')
        .update(readFileSync(join(root, rel)))
        .digest('hex');
      if (digest !== images.get(rel)) errors.push(rel + ' unexpected image content');
      files.push(rel);
      continue;
    }
    if (!ent.isFile() || !(plainNames.has(ent.name) || extensions.test(rel))) {
      errors.push(rel + ' unreviewed file type');
      continue;
    }
    files.push(rel);
    const lines = readFileSync(join(root, rel), 'utf8').split(/\r?\n/u);
    for (const [i, line] of lines.entries()) {
      if (
        envTemplates.has(rel) &&
        /^[A-Z0-9_]*(?:SECRET|KEY|PASSWORD|DATABASE_URL(?:_UNPOOLED)?|TOKEN|NEON_BRANCH(?:_ID)?|NEON_FUNCTION_HOST_SUFFIX)\s*=\s*\S/.test(
          line,
        )
      )
        errors.push(rel + ':' + (i + 1) + ' nonempty template');
      for (const [label, expression] of rules)
        if (expression.test(line)) errors.push(rel + ':' + (i + 1) + ' ' + label);
    }
  }
}
visit();
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else if (process.argv.includes('--list')) console.info(JSON.stringify(files.sort()));
else
  console.info(
    'Public source scan passed (' +
      files.length +
      ' files). Local settings, build output and Git history are outside this scan.',
  );
