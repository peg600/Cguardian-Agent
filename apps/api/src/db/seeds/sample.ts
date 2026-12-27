import { auctionEventRecordSchema, auctionSessionRecordSchema } from '@auction/contracts';
import { readFileSync } from 'node:fs';

// Keep parsing on the same boundary as imported catalogues. Only the opt-in db:sample command persists these synthetic records.
export function sampleAutumnCatalogue() {
  const shared = {
    startsAt: '2026-11-22T10:00:00+08:00',
    endsAt: '2026-11-22T19:00:00+08:00',
    // Exercise imported-record checks with invented data, separate from rolling demo seeds.
    isDemo: false,
    sourceUrl: 'https://auction.example.com/auctions/auction-result',
    sourceNote: '合成图录，仅用于功能验证。',
    description: '嘉德秋日雅集',
  };
  const event = auctionEventRecordSchema.parse({
    ...shared,
    id: 'ax-2026-xy001',
    title: '中国嘉德2026年秋季拍卖会',
    city: '北京',
    venue: '示例艺术中心',
    address: '示例路 1 号（测试地址）',
    previewStartsAt: null,
    previewEndsAt: null,
  });
  const rows: { id: string; title: string; category: string }[] = JSON.parse(
    readFileSync(
      new URL('../../../../../examples/catalogue/sessions.json', import.meta.url),
      'utf8',
    ),
  );
  const sessions = rows.map((row, i) =>
    auctionSessionRecordSchema.parse({
      ...shared,
      ...row,
      eventId: event.id,
      hall: '展厅 ' + (i + 1),
      lotCount: 5,
      subjects: ['近现代书画'],
    }),
  );
  return { event, sessions };
}
