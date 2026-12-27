import {
  auctionRecommendationsQuerySchema,
  auctionSessionsQuerySchema,
  auctionStatusLabels,
  auctionCategoryLabels,
} from '@auction/contracts';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import type { AgentTask } from '../agent/planner.js';
import { bounded } from '../agent/errors.js';
import { recordOperation } from '../adapters/tracing.js';
import { asksForPreferredSessions } from '../agent/preferences.js';
import { formatSchedules } from '../agent/answer-composer.js';
import type { AgentAnswer } from '../agent/ports.js';
import { domainAnswerSchema, sessionListSchema, sessionOutcome } from '../agent/protocol.js';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function auctionTime(startsAt: string, endsAt: string) {
  return timeFormat.formatRange(new Date(startsAt), new Date(endsAt));
}

// Keep the visible name a literal substring so a follow-up can search for it.
export function auctionTitle({ title, isDemo }: { title: string; isDemo: boolean }) {
  return isDemo ? title.replace(/(?: · 演示(?:历史)?拍卖会|演示专场)$/u, '') || title : title;
}

export function auctionPlace(name: string, isDemo: boolean) {
  return isDemo ? name.replace(/^(?:示例|演示)\s*/u, '') || name : name;
}

export async function answerAuctions(
  task: AgentTask,
  repository: AuctionRepository,
  signal: AbortSignal,
  timeout: number,
  eventId?: string,
): Promise<AgentAnswer> {
  const startedAt = Date.now();
  const args = task.arguments;
  const q = args.q?.trim() || null;
  const now = new Date();
  const page = args.page ?? 1;
  const historical =
    args.status === 'ended' ||
    !!args.endedBy ||
    (args.dateTo != null && Date.parse(args.dateTo + 'T00:00:00+08:00') + 86400000 <= +now);
  const recommend = args.recommend && !historical && args.intent !== 'session_detail';
  // A recurring time preference without a date or a named sale refers to
  // the live catalogue. An explicit historical lookup can still select it.
  const liveWindow =
    !!args.window &&
    !eventId &&
    !q &&
    !args.dateFrom &&
    !args.dateTo &&
    !/往[期届]|历史|以往|过去|回顾|已结束/u.test(task.question);
  const activeOnly =
    recommend ||
    (!historical &&
      args.intent !== 'session_detail' &&
      !args.status &&
      (liveWindow ||
        (args.remaining ?? /还有|剩余|剩下|没结束|未结束|接下来|近期|最近/u.test(task.question))));
  const { data, total } = await bounded(signal, timeout, async () => {
    if (
      !eventId &&
      recommend &&
      args.page == null &&
      !args.dateFrom &&
      !args.dateTo &&
      !args.endedBy &&
      !args.window &&
      !args.status &&
      !q
    ) {
      const filters = auctionRecommendationsQuerySchema.parse({
        ...(args.city ? { city: args.city } : {}),
        ...(args.category ? { category: args.category } : {}),
        ...(args.subject ? { subject: args.subject } : {}),
        limit: 5,
      });
      return {
        data: (await repository.recommendations(filters, now)).data
          .map((result) => result.session)
          .filter((s) => s.status !== 'ended'),
        total: null,
      };
    }
    const filters = auctionSessionsQuerySchema.parse({
      page,
      pageSize: 5,
      ...(eventId && { eventId }),
      sort: args.status === 'ended' ? 'startDesc' : 'startAsc',
      ...Object.fromEntries(
        Object.entries({
          q,
          city: args.city,
          category: args.category,
          subject: args.subject,
          status: args.status,
          dateFrom: args.dateFrom,
          dateTo: args.dateTo,
          endedBy: args.endedBy,
        }).filter(([, value]) => value != null),
      ),
    });
    return repository.listSessions(
      {
        ...filters,
        ...(activeOnly && { activeOnly }),
        ...(args.window && { window: args.window }),
      },
      now,
    );
  });
  if (eventId && data.some((s) => s.eventId !== eventId))
    throw new Error('Catalogue returned a session outside the selected event');
  await recordOperation('tool', 'tool.auction', startedAt, {
    metadata: { sessions: data.length },
  });
  const first = data[0];
  const schedule = {
    eventId: eventId ?? null,
    eventTitle:
      eventId && first ? auctionTitle({ title: first.eventTitle, isDemo: first.isDemo }) : null,
    topic: args.subject ?? (args.category && auctionCategoryLabels[args.category]) ?? null,
    remaining: activeOnly,
    ...(recommend && args.related && args.category && { related: true }),
    ...(recommend &&
      (args.city || args.category || args.subject) &&
      asksForPreferredSessions(task.question) && {
        preferenceFilter: [
          args.city,
          args.subject ?? (args.category && auctionCategoryLabels[args.category]),
        ]
          .filter(Boolean)
          .join('、'),
      }),
    rows: data.map((s) => ({
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      title: auctionTitle(s),
      city: s.city,
      ...(s.hall && { hall: auctionPlace(s.hall, s.isDemo) }),
      text: [
        `${auctionTitle(s)} · ${auctionStatusLabels[s.status]}`,
        auctionTime(s.startsAt, s.endsAt),
        [s.city, auctionPlace(s.venue, s.isDemo), s.hall && auctionPlace(s.hall, s.isDemo)]
          .filter(Boolean)
          .join(' · '),
      ].join('\n'),
    })),
  };
  const list = sessionListSchema.parse({
    kind: 'session_list',
    mode: recommend ? 'recommend' : 'list',
    ...(args.intent === 'session_detail' &&
      data.length &&
      total !== null &&
      total > 1 && { ambiguous: true }),
    total: recommend ? null : data.length ? total : 0,
    sessions: data.map((s) => ({
      eventId: s.eventId,
      sessionId: s.id,
      title: s.title,
      sourceUrl: s.sourceUrl,
    })),
    ...(args.intent !== 'session_detail' && { schedule }),
  });
  let answer = formatSchedules([{ ...list, schedule }]);
  if (list.ambiguous) answer += '\n\n有多个专场符合条件，请提供完整专场名称或开拍日期。';
  const result = { answer, sources: [] };
  if (!task.schemaVersion) return result;
  return domainAnswerSchema.parse({
    ...result,
    schemaVersion: 2,
    taskId: task.taskId,
    outcome: sessionOutcome(list),
    data: list,
  });
}
