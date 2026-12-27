import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { conversationMessageSchema, visibleReferences } from '@auction/contracts';

const source = {
  id: 'clause',
  documentId: 'policy',
  version: 'v1',
  title: '参拍规则',
  url: 'https://www.cguardian.com/help-center/buyers-guide?tabId=offlineAuctionGuide',
};
const message = {
  id: randomUUID(),
  conversationId: randomUUID(),
  role: 'assistant',
  sequence: 1,
  createdAt: new Date().toISOString(),
  clientMessageId: null,
  sources: [{ ...source, excerpt: '仅作内部核对。' }],
};

it('removes only the legacy citation format tied to the saved evidence', () => {
  const content =
    '拍品 · 专场（依据《参拍规则》：仅作内部核对。）\n费用标准：按规定交纳。 [1]\n\n来源：[1] 《参拍规则》（v1）';
  const parsed = conversationMessageSchema.parse({ ...message, content });
  expect(parsed.content).toBe('拍品 · 专场\n费用标准：按规定交纳。');
  expect(parsed.sources).toEqual([source]);
  expect(conversationMessageSchema.parse({ ...message, content, role: 'user' }).content).toBe(
    content,
  );
  expect(conversationMessageSchema.parse(parsed)).toEqual(parsed);
});

it('suppresses repeated text including numbered answers and the same link across passages', () => {
  const answer = '您好。\n1. 办理登记。\n2. 签署协议。\n还需要帮助吗？';
  expect(
    visibleReferences(answer, [
      { ...source, originalText: '办理登记。签署协议。' },
      { ...source, id: 'alias' },
    ]),
  ).toEqual([source]);
});

it('keeps independent original passages even on the same page and preserves decimals and negations', () => {
  const first = { ...source, originalText: '保证金为1.5万元。' };
  const second = { ...source, id: 'second', originalText: '支持电话竞投。' };
  expect(
    visibleReferences('保证金为15万元。不支持电话竞投。', [source, first, second, first]),
  ).toEqual([first, second]);
});

it('drops placeholder links and credentials without losing an independently approved passage', () => {
  const originalText = '测试条款。';
  const link = new URL(source.url);
  link.username = 'visitor';
  expect(
    visibleReferences('答复', [
      { ...source, url: 'https://auction.example.com/guide' },
      { ...source, url: link.href, originalText },
    ]),
  ).toEqual([{ ...source, url: null, originalText }]);
});
