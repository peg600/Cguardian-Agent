import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';

test('deployed handler streams the sample answers to the production widget', async ({ page }) => {
  const connection = process.env.DEMO_TEST_DATABASE_URL;
  test.skip(!connection, 'Run the database suite first on an isolated pgvector database');
  const target = new URL(connection);
  if (target.hostname !== '127.0.0.1' || target.pathname !== '/auction_demo_qa' || target.search)
    throw Error('Dedicated test database required');

  // Reproduce the rewrite at the HTTP boundary. Serve the actual Vite bundle.
  let api;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      url.searchParams.set('__route', url.pathname.slice(5));
      req.url = '/api' + url.search;
      return api(req, res);
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const types = { js: 'text/javascript', css: 'text/css', png: 'image/png', webp: 'image/webp' };
    const asset = /^\/assets\/[\w-]+\.(js|css|png|webp)$/.exec(path);
    if (path !== '/index.html' && !asset) return res.writeHead(404).end();
    const body = await readFile('dist' + path);
    const mime = asset ? types[asset[1]] : 'text/html';
    res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const saved = { ...process.env };
  const original = globalThis.fetch;
  try {
    Object.assign(process.env, {
      OPENAI_API_KEY: 'fixture',
      DATABASE_URL: connection,
      CHECKPOINT_DATABASE_URL: connection,
      WEB_ORIGIN: origin,
      SESSION_SECRET: randomBytes(32).toString('hex'),
      WORKER_CONCURRENCY: '3',
      DEMO_DAILY_LIMIT: '100000',
      DEMO_BUDGET_USD: '25',
      DEMO_BUDGET_SCOPE: 'demo',
    });
    const { localModel } = await import('../../apps/api/dist/demo/adapter.js');
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url) === 'https://api.openai.com/v1/embeddings')
        return Response.json({
          usage: { prompt_tokens: 12, total_tokens: 12 },
          data: [{ index: 0, embedding: Array(1024).fill(0.1) }],
        });
      if (String(url) !== 'https://api.openai.com/v1/responses')
        throw Error('Unexpected destination');
      const name = body.text.format.name;
      const input = JSON.parse(body.input);
      const output =
        name === 'knowledge_ranking'
          ? { ids: input.candidates.map((c) => c.id) }
          : name === 'policy_evidence_layout'
            ? {
                mode: 'combine',
                selected: input.evidence.flatMap((e) => e.sentences.map((s) => s.id)),
                followUp: 'none',
              }
            : await localModel.generate(name, { parse: (value) => value }, '', input, init.signal);
      return Response.json({
        status: 'completed',
        usage: { input_tokens: 300, output_tokens: 80, total_tokens: 380 },
        output: [
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: JSON.stringify(output) }],
          },
        ],
      });
    };
    api = (await import('../../api/index.mjs')).default;
    const failed = [];
    page.on('response', (res) => {
      if (res.url().includes('/api/') && res.status() >= 400) failed.push(res.status());
    });
    const ready = await page.request.get(origin + '/api/health/ready');
    expect(ready.status(), await ready.text()).toBe(200);
    for (const [example, answer] of [
      ['专场咨询', '2300'],
      ['拍品查询', '游鱼四尾'],
      ['提货指南', '提货授权书'],
    ]) {
      await page.goto(origin);
      await page.getByRole('button', { name: new RegExp(example) }).click();
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByRole('dialog')).toContainText(answer, { timeout: 10000 });
    }
    await page.goto(origin);
    for (const image of ['.wordmark img', '.landscape img']) {
      await expect
        .poll(() => page.locator(image).evaluate((el) => el.naturalWidth))
        .toBeGreaterThan(0);
    }
    const dialog = page.getByRole('dialog');
    const nav = page.getByRole('navigation');
    await expect(nav.getByRole('link')).toHaveText(['首页']);
    await expect(nav.getByRole('button')).toHaveCount(0);
    const composer = dialog.getByRole('textbox', { name: '输入问题' });
    const firstExample = page.getByRole('button', { name: /专场咨询/ });
    await firstExample.click();
    await expect(composer).toHaveValue('墨韵清赏专场在哪个厅？保证金是多少？');
    await composer.fill('保留我的问题');
    await page.getByRole('button', { name: /提货指南/ }).click();
    await expect(composer).toHaveValue('保留我的问题');
    await expect(dialog.getByRole('button', { name: '拍卖日程' })).toBeDisabled();
    await composer.fill('');
    await firstExample.click();
    await expect(dialog.getByRole('button', { name: '拍卖日程' })).toBeEnabled();
    const shortcut = (name) => dialog.getByRole('button', { name, exact: true }).click();
    await shortcut('拍卖日程');
    await expect(dialog).toContainText('最近有哪些拍卖会？');
    await expect(dialog).not.toContainText('墨韵清赏专场在哪个厅？');
    await expect(dialog).toContainText('拍卖日程（北京时间）', { timeout: 10000 });
    await expect(dialog).toContainText('即将开始');
    await expect(dialog).not.toContainText(/已结束|夏日藏趣|\/events\//u);
    await shortcut('竞买指南');
    await expect(dialog).toContainText('本人有效身份证件', { timeout: 10000 });
    const guide = dialog.getByRole('link', { name: '首次参拍与现场登记', exact: true });
    await expect(guide).toBeVisible({ timeout: 10000 });
    await expect(dialog.getByText('参考资料', { exact: true })).toBeVisible();
    await expect(guide).toHaveAttribute(
      'href',
      'https://www.cguardian.com/help-center/buyers-guide?tabId=offlineAuctionGuide',
    );
    await expect(dialog.locator('summary').filter({ hasText: '查看原文' })).toHaveCount(0);
    await shortcut('预约咨询');
    await expect(dialog).toContainText('您想咨询哪个专场', { timeout: 10000 });
    await expect(dialog.getByRole('button', { name: '确认提交' })).toHaveCount(0);
    await expect(dialog.getByRole('textbox', { name: '输入问题' })).toBeEnabled();
    for (const [daily, budget, message] of [
      ['1', '25', '今日演示请求次数已用完，将于明天北京时间 00:00 自动恢复。'],
      ['100000', '0.000001', '演示累计费用预算不足，不会在零点自动恢复，请联系管理员。'],
    ]) {
      process.env.DEMO_DAILY_LIMIT = daily;
      process.env.DEMO_BUDGET_USD = budget;
      await page.goto(origin);
      await composer.fill('我想对比一下两个书画专场的时间和保证金。');
      await dialog.getByRole('button', { name: '发送', exact: true }).click();
      await expect(dialog).toContainText(message, { timeout: 10000 });
    }
    expect(failed).toEqual([]);
  } finally {
    await page.close();
    server.closeAllConnections();
    server.close();
    globalThis.fetch = original;
    for (const name of [
      'OPENAI_API_KEY',
      'DATABASE_URL',
      'CHECKPOINT_DATABASE_URL',
      'WEB_ORIGIN',
      'SESSION_SECRET',
      'WORKER_CONCURRENCY',
      'DEMO_DAILY_LIMIT',
      'DEMO_BUDGET_USD',
      'DEMO_BUDGET_SCOPE',
      'AUCTION_PROFILE',
    ]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});
