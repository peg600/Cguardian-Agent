import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { demoServer } from './server.js';
import { isolateDemo } from './environment.js';
import { localModel } from './adapter.js';

const ink = '墨韵清赏专场在哪个厅？保证金是多少？';
const jade = '玉色流光专场的保证金是多少？查不到就帮我预约咨询';
const fields = {
  name: '访客',
  question: '需要核实保证金',
  auctionSessionId: 'demo-session-autumn-jade',
  consent: true,
};
const apps: ReturnType<typeof demoServer>[] = [];
function setup(model?: typeof localModel) {
  const app = demoServer(model);
  apps.push(app);
  const post = (payload: Record<string, unknown>, path = 'turn') =>
    app.inject({ method: 'POST', url: '/api/demo/' + path, payload });
  const ask = async (text: string, sessionId?: string) => {
    const res = await post({ text, sessionId });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  return { app, post, ask };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
describe('local desk over HTTP and the checkpointed graph', () => {
  it('answers the three chat shortcuts in one session without model calls', async () => {
    const generate = vi.fn(async () => {
      throw Error('unexpected model call');
    });
    const { ask } = setup({ generate });
    const first = await ask('最近有哪些拍卖会？');
    expect(first.answer).toContain('即将开始');
    expect(first.answer).not.toMatch(/夏日藏趣|已结束|\/events\//u);
    const guide = await ask('第一次参拍需要准备哪些材料？', first.sessionId);
    expect(guide.answer).toContain('本人有效身份证件');
    const booking = await ask('我想预约咨询', first.sessionId);
    expect(booking.answer).toContain('您想咨询哪个专场');
    expect(generate).not.toHaveBeenCalled();
  });

  it('applies declared preferences after the history window rolls over and respects clearing', async () => {
    const generate = vi.spyOn(localModel, 'generate');
    const { ask } = setup(localModel);
    const first = await ask('我只考虑北京的拍卖会，预算在十万元以内，主要喜欢书画。');
    const id = first.sessionId;
    expect(first.answer).toContain('100000 元');
    for (let i = 0; i < 5; i++) await ask('最近有哪些拍卖会？', id);
    const answer = (await ask('按我的偏好推荐专场', id)).answer;
    expect(answer).toContain('按北京、中国书画筛选');
    expect(answer).toContain('墨韵清赏');
    expect(answer).not.toMatch(/玉色流光|符合预算/u);
    expect((await ask('我说错了，改成上海', id)).answer).toContain('上海');
    expect((await ask('我的偏好是什么？', id)).answer).not.toContain('北京');
    expect((await ask('清空我的偏好', id)).answer).toContain('已清空');
    expect((await ask('按我的偏好推荐专场', id)).answer).toContain('哪个城市');
    expect(generate.mock.calls.map(([operation]) => operation)).toEqual([
      'customer_response',
      'customer_response',
    ]);
  });
  it('uses the scoped amount and never reuses it for another lot or an ambiguous request', async () => {
    const { ask } = setup();
    const result = await ask(ink);
    expect(result.answer).toMatch(/A 厅/);
    expect(result.answer).not.toMatch(/在哪个厅|保证金是多少|专场详情\n/u);
    expect(result.answer).toContain('2300');
    expect(result.sources).toEqual([]);
    const id = result.sessionId;
    expect((await ask('这场的保证金呢？', id)).answer).toContain('2300');
    expect((await ask('查询《溪山小景》的拍品详情', id)).answer).toContain('溪山小景');
    expect((await ask('这场的保证金呢？', id)).choices).toHaveLength(2);
    expect((await ask('墨韵清赏和玉色流光的保证金分别是多少？', id)).answer).not.toContain('2300');
    expect((await ask('墨韵清赏的保证金多久退还？', id)).answer).not.toContain('2300');
    expect((await ask('提货在哪里？', id)).answer).not.toContain('授权书');
  });
  it.each([
    ['2026-12-27T16:59:59+08:00', true],
    ['2026-12-27T17:00:00+08:00', false],
  ] as const)('combines remaining sessions and a recommendation at %s', async (time, available) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(time) });
    try {
      const { ask } = setup();
      const { answer } = await ask('现在进行的这场还有哪些拍场？有无瓷器的拍场推荐');
      expect(answer).not.toMatch(/还有哪些|有无|[？?]|匹配专场|第.*页|列出第|已结束/u);
      expect(answer.match(/专场安排/g)).toHaveLength(1);
      expect(answer.match(/^\d+\. /gm)).toEqual(['1. ', '2. ', '3. ', '4. ', '5. ']);
      expect(answer).toContain('玉色流光');
      expect(answer).toContain('墨韵清赏');
      if (available) {
        expect(answer.match(/器物新赏/g)).toHaveLength(1);
        expect(answer).toContain('推荐｜器物新赏');
      } else {
        expect(answer).toContain('目前没有可推荐的瓷器专场');
        expect(answer).not.toContain('器物新赏');
        expect(answer).toContain('时代色彩');
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it('retains list filters on a page request and strips unavailable links', async () => {
    const { ask } = setup();
    expect((await ask('云间拾墨专场在哪个厅？')).answer).toContain('展厅 2');
    const first = await ask('有哪些书画专场？');
    expect(first.answer).not.toMatch(/目录[：:]\s*(?:\n|$)|\/sessions\//);
    const next = await ask('第2页', first.sessionId);
    expect(first.answer).not.toContain('页');
    expect(next.answer).not.toMatch(/页|匹配专场|列出第/u);
    expect(next.answer).toContain('专场安排');
    expect(next.answer).not.toBe(first.answer);
  });
  it('requires missing evidence and explicit conditional intent to open a conditional draft', async () => {
    const { ask } = setup();
    expect((await ask(ink + '查不到就帮我预约咨询')).form).toBeUndefined();
    expect((await ask('玉色流光专场的保证金是多少？')).form).toBeUndefined();
    const choice = await ask('保证金是多少？查不到就帮我预约咨询');
    const opened = await ask(choice.choices[1], choice.sessionId);
    expect(opened.form.status).toBe('collecting');
    expect(opened.answer).not.toMatch(/example\.com|\/sessions\//);
  });
  it('names the selected session and uses it for side questions until the visitor changes or cancels it', async () => {
    const { ask, post } = setup();
    const { sessionId, form } = await ask('我想预约咨询');
    const choose = async (version: number, auctionSessionId: string) => {
      const result = await post({
        sessionId,
        version,
        action: 'prepare',
        fields: { ...fields, auctionSessionId, question: '保证金怎么缴' },
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json();
    };
    const ink = await choose(form.version, 'demo-session-autumn-ink');
    expect(ink.answer).toContain('已记录：专场「墨韵清赏——中国书画演示专场」');
    const how = await ask('这个拍场保证金如何缴纳', sessionId);
    expect(how.answer).toContain('墨韵清赏');
    expect(how.answer).toContain('2300');
    expect(how.answer).toContain('通用指南');
    expect(how.answer).toContain('签署竞买协议');
    expect(how.answer).not.toMatch(/选择专场|请提供|demo-session|5,000/u);
    expect(how.sources).toContainEqual(
      expect.objectContaining({
        title: '首次参拍与现场登记',
        url: 'https://www.cguardian.com/help-center/buyers-guide?tabId=offlineAuctionGuide',
      }),
    );
    expect(how.form).toEqual(ink.form);
    const short = await ask('这个拍场保证金怎么缴？', sessionId);
    expect(short.answer).toContain('2300');
    expect(short.answer).toContain('通用指南');
    const pickup = await ask('这个专场可以委托他人代领拍品吗？', sessionId);
    expect(pickup.answer).toContain('未能确认');
    expect(pickup.answer).toContain('提货授权书');
    expect(pickup.answer).not.toContain('2300');
    expect(pickup.sources).toContainEqual(
      expect.objectContaining({ title: '自行提货与委托代领手续' }),
    );
    expect((await ask('这场的保证金是多少？', sessionId)).answer).toContain('2300');
    expect((await ask('想了解一下我选的专场要交多少保证金？', sessionId)).answer).toContain('2300');
    const other = await ask('玉色流光专场的保证金是多少？', sessionId);
    expect(other.answer).not.toContain('2300');
    expect(other.form).toEqual(ink.form);
    const jade = await choose(ink.form.version, fields.auctionSessionId);
    expect(jade.answer).toContain('玉色流光');
    const changed = await ask('这个专场的保证金是多少？', sessionId);
    expect(changed.answer).toContain('玉色流光');
    expect(changed.answer).not.toMatch(/2300|墨韵清赏/u);
    expect(changed.form).toEqual(jade.form);
    await post({ sessionId, version: jade.form.version, action: 'cancel' });
    expect((await ask('这个拍场保证金如何缴纳', sessionId)).choices).toHaveLength(2);
  });
  it('isolates drafts, checks consent and version, preserves a side question and replays one receipt', async () => {
    const { ask, post } = setup();
    const { sessionId, form } = await ask(jade);
    const other = await ask('你好');
    const update = { sessionId, action: 'prepare', version: form.version, fields };
    expect((await post({ ...update, sessionId: other.sessionId })).statusCode).toBe(409);
    expect((await post({ ...update, action: 'confirm', fields: undefined })).statusCode).toBe(409);
    for (const patch of [
      { consent: false },
      { name: 'demo@example.test' },
      { question: '给 demo@example.test 发邮件' },
      { auctionSessionId: 'unknown' },
    ]) {
      expect((await post({ ...update, fields: { ...fields, ...patch } })).statusCode).toBe(400);
    }
    const ready = (await post(update)).json().form;
    expect(ready.status).toBe('ready');
    expect((await post(update)).statusCode).toBe(409);
    const side = await ask('委托他人代领拍品需要什么材料？', sessionId);
    expect(side.form).toEqual(ready);
    expect(side.answer).toContain('授权书');
    const confirm = { sessionId, version: ready.version, action: 'confirm' };
    const receipt = (await post(confirm)).json();
    expect(receipt.answer).toContain('DEMO-');
    expect((await post(confirm)).json().answer).toBe(receipt.answer);
    expect((await post({ sessionId }, 'close')).statusCode).toBe(200);
    expect((await post(confirm)).statusCode).toBe(410);
  });
  it('never repeats a booking request while paging or retains a conflicting city', async () => {
    const { ask, post } = setup();
    const { sessionId, form } = await ask('有哪些书画专场？顺便帮我预约咨询');
    expect((await post({ sessionId, version: form.version, action: 'cancel' })).statusCode).toBe(
      200,
    );
    expect((await ask('第2页', sessionId)).form).toBeUndefined();
    await ask('上海的墨韵清赏保证金是多少？', sessionId);
    expect((await ask('那这场保证金多少？', sessionId)).answer).not.toContain('2300');
  });
  it('invalidates cancelled versions and rejects stale IDs', async () => {
    const { ask, post } = setup();
    const { sessionId, form } = await ask('预约咨询');
    const cancel = { sessionId, version: form.version, action: 'cancel' };
    expect((await post(cancel)).json().form).toBeUndefined();
    expect((await ask('预约咨询', sessionId)).form.version).toBeGreaterThan(form.version);
    expect((await post(cancel)).statusCode).toBe(409);
    expect((await post({ sessionId: randomUUID(), text: '你好' })).statusCode).toBe(410);
  });
  it('refuses cross-origin requests, extra fields and oversized payloads', async () => {
    const { app, post } = setup();
    expect(
      (await app.inject({ url: '/api/demo/info', headers: { origin: 'https://outside.example' } }))
        .statusCode,
    ).toBe(403);
    expect((await post({ text: '你好', confirmed: true })).statusCode).toBe(400);
    expect((await post({ text: 'x'.repeat(9000) })).statusCode).toBe(400);
  });
  it('limits model turns without throttling the metadata endpoint', async () => {
    const { app, post } = setup({ ...localModel });
    for (let i = 0; i < 12; i++) expect((await post({ text: '你好' })).statusCode).toBe(200);
    expect((await post({ text: '你好' })).statusCode).toBe(429);
    expect((await app.inject('/api/demo/info')).statusCode).toBe(200);
  });
  it('disables inherited tracing, then handles a complete local turn without fetch', async () => {
    const env: NodeJS.ProcessEnv = {
      LANGSMITH_TRACING: 'true',
      LANGCHAIN_DEBUG: 'true',
      LANGFUSE_ENABLED: 'true',
    };
    isolateDemo(env);
    expect([env.LANGSMITH_TRACING, env.LANGCHAIN_DEBUG, env.LANGFUSE_ENABLED]).toEqual([
      'false',
      'false',
      'false',
    ]);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('network disabled'));
    await setup().ask(ink);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
