import {
  composeAnswer,
  asSchedule,
  projectSchedule,
  sameScheduleEvent,
} from './answer-composer.js';
import { catalogueLifetime, type LastResult } from './conversation-memory.js';
import { domainAnswerSchema, type DomainAnswer } from './protocol.js';
import { redactContacts } from '../tools/contact-text.js';

const labels = { events: '场拍卖会', sessions: '个专场', lots: '件拍品' };

function selection(results: DomainAnswer[], expiresAt: number): LastResult | undefined {
  const data = results[0]?.data;
  if (!data || data.kind === 'policy' || data.ambiguous) return;
  if (results.length === 1 && data.kind === 'event_list')
    return {
      kind: 'events',
      expiresAt,
      items: data.events.map(({ eventId, title }) => ({ eventId, title })),
    };
  if (data.kind !== 'session_list') return;
  if (results.length === 1 && data.lots)
    return {
      kind: 'lots',
      expiresAt,
      items: data.lots.map(({ eventId, sessionId, lotId, itemCode, title, artistName }) => ({
        eventId,
        sessionId,
        lotId,
        itemCode,
        title,
        artistName: redactContacts(artistName).slice(0, 100),
      })),
    };
  let sessions = data.sessions;
  if (results.length > 1) {
    const lists = results.map(asSchedule).filter((list) => list !== undefined);
    if (lists.length !== results.length || !sameScheduleEvent(lists)) return;
    sessions = projectSchedule(lists).sessions;
  }
  const times = new Map(
    results.flatMap((r) => {
      if (r.data.kind !== 'session_list') return [];
      const { sessions, schedule, timing } = r.data;
      return sessions.map((s, i) => [s.sessionId, schedule?.rows[i] ?? timing] as const);
    }),
  );
  return {
    kind: 'sessions',
    expiresAt,
    ...(data.schedule?.eventTitle && {
      eventTitle: redactContacts(data.schedule.eventTitle).slice(0, 100),
    }),
    items: sessions.map(({ eventId, sessionId, title }) => {
      const row = times.get(sessionId);
      return {
        eventId,
        sessionId,
        title,
        ...(row?.city && { city: row.city }),
        ...(row?.endsAt && { startsAt: row.startsAt, endsAt: row.endsAt }),
      };
    }),
  };
}

// Only full, unambiguous titles that reached the customer can be used as
// ordinal references. Do not silently retain omitted or reordered candidates.
export function visibleResearch(content: string, results: DomainAnswer[]) {
  const positions = new Map<
    number,
    {
      session: NonNullable<ReturnType<typeof sessionFor>>;
      lot?: import('./lot-schemas.js').LotSummary;
    }
  >();
  function sessionFor(r: DomainAnswer, index: number) {
    const d = r.data;
    if (d.kind !== 'session_list') return;
    const lot = d.lots?.[index];
    return lot ? d.sessions.find((s) => s.sessionId === lot.sessionId) : d.sessions[index];
  }
  for (const r of results) {
    if (!r.study || r.data.kind !== 'session_list' || r.data.ambiguous) return [];
    for (const [index, f] of r.study.facts.entries()) {
      const session = sessionFor(r, index);
      const lot = r.data.lots?.[index];
      if (!session || !(lot?.title ?? session.title).startsWith(f.title)) return [];
      const pos = content.indexOf(f.title);
      if (pos < 0) continue;
      const old = positions.get(pos);
      if (old && (old.session.sessionId !== session.sessionId || old.lot?.lotId !== lot?.lotId))
        return [];
      positions.set(pos, { session, ...(lot && { lot }) });
    }
  }
  const ordered = [...positions].sort(([a], [b]) => a - b).map(([, r]) => r);
  if (ordered.some((r) => !!r.lot !== !!ordered[0]?.lot)) return [];
  return ordered;
}

// Reuse only visible catalogue answers that can be matched to the delivered
// message. A different event, no match or ambiguity supersedes the previous focus.
export function compactCatalogue(content: string, values: unknown[], createdAt: Date, now: Date) {
  const results: DomainAnswer[] = [];
  for (const value of values) {
    const answer = domainAnswerSchema.safeParse(value);
    if (!answer.success) return { content };
    results.push(answer.data);
  }
  if (results.some((r) => r.study)) {
    const expiresAt = +createdAt + catalogueLifetime;
    if (expiresAt <= +now) return { content: '之前的目录查询已过期。' };
    const visible = visibleResearch(content, results);
    if (!visible.length) return { content };
    const lastResult: LastResult = {
      expiresAt,
      kind: visible[0]?.lot ? 'lots' : 'sessions',
      items: visible.map(({ session, lot }) => ({
        sessionId: session.sessionId,
        eventId: session.eventId,
        title: (lot?.title ?? session.title).slice(0, 100),
        ...(lot && {
          lotId: lot.lotId,
          itemCode: lot.itemCode,
          artistName: lot.artistName.slice(0, 100),
        }),
      })),
    };
    return { content, lastResult };
  }
  const rendered = composeAnswer(results).answer;
  if (!rendered || !content.includes(rendered)) return { content };
  const list = selection(results, +createdAt + catalogueLifetime);
  if (!list || !list.items.length) return { content };
  const compact = content.replace(rendered, `已返回${list.items.length}${labels[list.kind]}。`);
  if (list.expiresAt <= +now) return { content: compact };
  const items = list.items.map((item) => ({
    ...item,
    title: Array.from(
      redactContacts(item.title).replace(/(?: · 演示(?:历史)?拍卖会|演示专场)$/u, '') || '未命名',
    )
      .slice(0, 48)
      .join(''),
  }));
  return { content: compact, lastResult: { ...list, items } };
}
