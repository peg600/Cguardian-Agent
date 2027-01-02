import { expect, test as base, type Page } from '@playwright/test';
import { compileWidget, serveWidget } from './host.js';
import type { WidgetApi } from './widget-api.js';

let bundle: Awaited<ReturnType<typeof compileWidget>>;
const test = base.extend<{ api: WidgetApi }>({
  api: async ({ page }, use) => {
    const host = await serveWidget(bundle);
    try {
      page.on('pageerror', (error) => host.api.violations.push(error.message));
      await page.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === host.url) return route.continue();
        host.api.violations.push('组件请求了宿主以外的地址');
        return route.abort();
      });
      await page.goto(host.url);
      await expectUnmounted(page);
      expect(host.api.calls).toEqual([]);
      await use(host.api);
      expect(host.api.violations).toEqual([]);
    } finally {
      await host.close();
    }
  },
});
test.beforeAll(async () => {
  bundle = await compileWidget();
});

async function expectUnmounted(page: Page) {
  // The parent has no launcher. No panel elements should remain inside or outside it.
  await expect(page.locator('#widget > *, body > :not(#widget, #outside, script)')).toHaveCount(0);
}

async function open(page: Page) {
  await page.locator('#widget').dispatchEvent('host:mount');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('body > dialog')).toHaveCount(1);
  return dialog;
}

async function send(page: Page, api: WidgetApi, text: string) {
  await page.getByRole('textbox', { name: '输入问题' }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => api.sent.at(-1)).toBe(text);
  await expect.poll(() => api.connected).toBe(true);
}

test('桌面高度随窗口变化并受上下限约束，宿主页样式独立', async ({ page, api }) => {
  const dialog = await open(page);
  const heading = dialog.locator(':scope > header');
  await expect(heading).toHaveCSS('background-color', 'rgb(193, 32, 51)');
  await expect(heading).toHaveCSS('height', '54px');
  await expect(heading.getByRole('heading')).toHaveCSS('font-size', '16px');
  await expect(heading.locator('.badge')).toHaveCSS('width', '30px');
  await expect(heading.getByRole('button')).toHaveCSS('width', '44px');
  await expect(heading.getByRole('button')).toHaveCSS('height', '44px');
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  await expect(heading.getByRole('heading')).toHaveText('嘉德智能助手');
  await expect(page.locator('body')).toHaveCSS('margin', '13px');
  await expect(page.locator('#outside')).toHaveCSS('color', 'rgb(24, 51, 77)');
  for (const [height, expected] of [
    [700, 600],
    [900, 720],
    [1200, 800],
  ] as const) {
    await page.setViewportSize({ width: 1024, height });
    await expect(dialog).toHaveCSS('width', '400px');
    await expect(dialog).toHaveCSS('height', expected + 'px');
  }
  await page.setViewportSize({ width: 1280, height: 480 });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  expect(api.calls).toEqual([]);
});

test('窄屏为右侧模态抽屉，小屏占满可视区，支持自定义标题', async ({ page, api }) => {
  await page.setViewportSize({ width: 1023, height: 768 });
  await page.goto(page.url() + '?title=专场咨询');
  const dialog = await open(page);
  await expect(dialog.getByRole('heading', { name: '专场咨询' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '关闭专场咨询' })).toBeVisible();
  await expect(page.locator('dialog:modal')).toBeVisible();
  await expect.poll(() => dialog.boundingBox()).toEqual({ x: 623, y: 0, width: 400, height: 768 });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(dialog.locator(':scope > header')).toHaveCSS('height', '50px');
  await expect(dialog.locator('header button svg')).toHaveCSS('width', '18px');
  await expect.poll(() => dialog.boundingBox()).toEqual({ x: 0, y: 0, width: 375, height: 812 });
  await page.keyboard.press('Escape');
  await expectUnmounted(page);
  expect(api.calls).toEqual([]);
});

for (const [name, question, width] of [
  ['拍卖日程', '最近有哪些拍卖会？', 1440],
  ['竞买指南', '第一次参拍需要准备哪些材料？', 375],
  ['预约咨询', '我想预约咨询', 320],
] as const) {
  test(name + '在新会话中可直接作为第一条消息发送', async ({ page, api }) => {
    await page.setViewportSize({ width, height: 800 });
    const dialog = await open(page);
    const shortcuts = dialog.locator('.quick button');
    await expect(shortcuts).toHaveCount(3);
    for (const button of await shortcuts.all()) {
      expect(await button.isEnabled()).toBe(true);
      await expect(button).toHaveCSS('color', 'rgb(193, 32, 51)');
    }
    expect(api.calls).toEqual([]);
    await dialog.getByRole('button', { name, exact: true }).click();
    await expect.poll(() => api.sent).toEqual([question]);
    await expect.poll(() => api.connected).toBe(true);
    await expect(shortcuts.first()).toBeDisabled();
    expect(api.conversations).toHaveLength(1);
  });
}

test('仅首次发送建会话，流中断后续读，关窗断开并清空记录', async ({ page, api }) => {
  const dialog = await open(page);
  expect(api.calls).toEqual([]);
  await send(page, api, '请问竞买保证金是多少？');
  expect(api.calls.slice(0, 3)).toEqual([
    'POST /api/visitor-session',
    'POST /api/conversations',
    expect.stringMatching(/^GET \/api\/conversations\/[^/]+\/runs$/),
  ]);
  api.event('answer.preview', '正在核对竞买说明');
  await expect(dialog).toContainText('正在核对竞买说明');
  api.disconnect();
  await expect.poll(() => api.cursors).toEqual([0, 1]);
  api.event('answer.delta', '本场保证金为 2300 元。');
  await expect(dialog).toContainText('本场保证金为 2300 元。');
  expect(api.sent).toEqual(['请问竞买保证金是多少？']);
  await expect(dialog).not.toContainText(/历史会话|历史记录|AI\s*生成/);
  await expect(dialog.getByRole('button', { name: /点赞|点踩|有帮助|没帮助/ })).toHaveCount(0);
  await page.getByRole('button', { name: '关闭嘉德智能助手' }).click();
  await expectUnmounted(page);
  await expect.poll(() => api.connected).toBe(false);
  const count = api.calls.length;
  await open(page);
  await expect(dialog).not.toContainText(/竞买保证金|2300/);
  expect(api.calls).toHaveLength(count);
  await send(page, api, '下一场何时开始？');
  expect(new Set(api.conversations).size).toBe(2);
});

test('跨屏切换保留输入，父层主动卸载会断开事件流并清空面板', async ({ page, api }) => {
  const dialog = await open(page);
  const input = dialog.getByRole('textbox', { name: '输入问题' });
  const question = '预展何时开始？';
  await input.fill(question);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('dialog:modal')).toBeVisible();
  await expect(input).toHaveValue(question);
  expect(api.calls).toEqual([]);
  await dialog.getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(() => api.sent).toEqual([question]);
  await expect.poll(() => api.connected).toBe(true);
  await page.locator('#widget').dispatchEvent('host:unmount');
  await expectUnmounted(page);
  await expect.poll(() => api.connected).toBe(false);
  await open(page);
  await expect(input).toHaveValue('');
  await expect(dialog).not.toContainText(question);
  expect(api.conversations).toHaveLength(1);
});

const registration = {
  id: 'registration',
  documentId: 'buyers-guide',
  version: 'v1',
  title: '首次参拍与现场登记',
  url: 'https://www.cguardian.com/help-center/buyers-guide?tabId=offlineAuctionGuide',
};

test('旧消息中的有效网址直接显示，同一链接只列一次，摘要不作原文', async ({ page, api }) => {
  const dialog = await open(page);
  await send(page, api, '第一次参拍需要什么材料？');
  const legacy = { ...registration, excerpt: '仅作检索提示的旧摘要' };
  api.finishAnswer('现场登记时请携带本人有效身份证件。', [
    legacy,
    { ...registration, id: 'other-chunk', documentId: 'another-guide', title: '登记手续' },
  ]);
  await expect(dialog.getByText('参考资料', { exact: true })).toBeVisible();
  const link = dialog.getByRole('link');
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute('href', registration.url);
  await expect(dialog).not.toContainText(legacy.excerpt);
  await expect(dialog.locator('summary, blockquote')).toHaveCount(0);
});

test('同一网页的不同章节各自展示对应原文', async ({ page, api }) => {
  const dialog = await open(page);
  await send(page, api, '现场怎么登记，预展在哪儿？');
  const first = { ...registration, originalText: '登记处设在一楼。' };
  const second = {
    ...registration,
    id: 'preview',
    documentId: 'preview-guide',
    title: '预展与查验拍品',
    originalText: '预展地点见专场公告。',
  };
  api.finishAnswer('可到一楼登记，预展地点请查阅公告。', [first, second]);
  for (const source of [first, second]) {
    const entry = dialog.locator('.reference').filter({ hasText: source.title });
    await entry.locator('summary').click();
    await expect(entry.locator('blockquote')).toHaveText(source.originalText);
  }
});

test('无网址时可展开明确提供的原文', async ({ page, api }) => {
  const dialog = await open(page);
  await send(page, api, '登记时需要出示证件吗？');
  const originalText = '本人办理现场登记时，请在登记台出示有效身份证件。';
  api.finishAnswer('请出示本人有效身份证件。', [{ ...registration, url: null, originalText }]);
  const summary = dialog.locator('summary').filter({ hasText: '查看原文' });
  await expect(summary).toBeVisible();
  await expect(dialog.getByRole('link')).toHaveCount(0);
  await expect(dialog.locator('blockquote')).toBeHidden();
  await summary.click();
  await expect(dialog.locator('blockquote')).toBeVisible();
  await expect(dialog.locator('blockquote')).toHaveText(originalText);
});

test('无可用链接或独立原文时不保留空来源区', async ({ page, api }) => {
  const dialog = await open(page);
  await send(page, api, '首次参拍怎么办理登记？');
  const answer = '请携带本人有效身份证件办理登记。';
  const unavailable = { ...registration, url: null };
  api.finishAnswer(answer, [
    unavailable,
    { ...unavailable, id: 'repeated', originalText: answer },
    { ...unavailable, id: 'blank', originalText: '   ' },
    { ...registration, id: 'invalid', url: 'ftp://www.cguardian.com/help-center/buyers-guide' },
  ]);
  await expect(dialog.getByText(answer, { exact: true })).toBeVisible();
  await expect(dialog).not.toContainText(/参考资料|查看原文|首次参拍与现场登记/);
  await expect(dialog.locator('a, summary, blockquote')).toHaveCount(0);
});

test('预约等待补充时独立插问，回答和原草稿同时保留', async ({ page, api }) => {
  const dialog = await open(page);
  await send(page, api, '请帮我预约咨询');
  api.waitForAppointment();
  await expect(dialog.getByText('从目录选择专场')).toBeVisible();
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await expect(dialog.getByRole('heading', { name: '请核对预约信息' })).toHaveCount(0);
  await expect(dialog).not.toContainText('访客甲');
  await expect(dialog.getByRole('button', { name: '确认提交' })).toHaveCount(0);
  await send(page, api, '可以委托代领吗？');
  const pickup = {
    id: 'entry',
    documentId: 'pickup',
    title: '提货说明',
    version: 'v1',
    url: 'https://www.cguardian.com/help-center/buyers-guide?tabId=fileDownload',
    originalText: '委托他人代领需提供签署的提货授权书。',
  };
  api.event('answer.delta', '请携带提货授权书。');
  api.finishAnswer('请携带提货授权书。', [pickup]);
  const link = dialog.getByRole('link', { name: pickup.title, exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', pickup.url);
  await expect(dialog.locator('blockquote')).toBeHidden();
  await dialog.locator('summary').filter({ hasText: '查看原文' }).click();
  await expect(dialog.locator('blockquote')).toHaveText(pickup.originalText);
  await expect(dialog.locator('blockquote')).toBeVisible();
  await expect(dialog.getByText('请携带提货授权书。', { exact: true })).toHaveCount(1);
  await expect(dialog.getByText('从目录选择专场')).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveAttribute(
    'placeholder',
    '输入专场名称，或继续提问…',
  );
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  expect(api.conversations).toHaveLength(1);
});

for (const stage of ['review', 'ready'] as const) {
  test('信息齐全后可核对并回到对话修改，仅同意联系后可提交 ' + stage, async ({ page, api }) => {
    const dialog = await open(page);
    await send(page, api, '我想预约咨询');
    api.waitForAppointment(stage);
    await expect(dialog.getByRole('heading', { name: '请核对预约信息' })).toBeVisible();
    await expect(dialog).toContainText('访客甲');
    await expect(dialog).toContainText('核对竞买保证金');
    await expect(dialog).toContainText('墨韵清赏——中国书画演示专场');
    await expect(dialog).not.toContainText('demo-session-autumn-ink');
    await expect(dialog).toContainText('g***@example.com');
    const submit = dialog.getByRole('button', { name: '确认提交' });
    if (stage === 'review') {
      await expect(dialog.getByRole('button', { name: '同意使用此联系方式联系我' })).toBeEnabled();
      await expect(submit).toBeDisabled();
    } else {
      await expect(dialog.getByRole('button', { name: '撤回联系同意' })).toBeEnabled();
      await expect(submit).toBeEnabled();
    }
    await dialog.getByRole('button', { name: '修改信息' }).click();
    await expect(dialog.getByRole('textbox')).toBeFocused();
  });
}

test('等待事件已处理时，重连可恢复首次读取失败的预约草稿，Esc 只收起取消确认', async ({
  page,
  api,
}) => {
  await page.setViewportSize({ width: 390, height: 740 });
  const dialog = await open(page);
  await page.route('**/api/runs/*/form', (route) => route.fulfill({ status: 503, json: {} }), {
    times: 1,
  });
  await send(page, api, '我想预约咨询');
  api.waitForAppointment();
  await dialog.getByRole('button', { name: '重新连接' }).click();
  await expect(dialog.getByText('从目录选择专场')).toBeVisible();
  const cancel = dialog.getByRole('button', { name: '取消这份草稿' });
  await cancel.click();
  await expect(dialog.getByRole('button', { name: '保留草稿' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cancel).toBeFocused();
  await expect(dialog).toBeVisible();
  expect(api.sent).toEqual(['我想预约咨询']);
});
