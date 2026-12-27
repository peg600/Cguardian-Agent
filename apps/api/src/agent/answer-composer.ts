import { combinedFeedback, type AgentAnswer } from './ports.js';
import type { SessionList, SessionRef } from './protocol.js';

type Schedule = SessionList & { schedule: NonNullable<SessionList['schedule']> };

// The same session can be returned by a broad search and a more specific recommendation.
// Keep its time and venue together, and never treat a title as an identifier.
export function projectSchedule(lists: Schedule[]) {
  const entries = new Map<
    string,
    { session: SessionRef; text: string; startsAt: string; recommended: boolean }
  >();
  const notes = new Set<string>();
  const event = lists.find((l) => l.schedule.eventTitle)?.schedule.eventTitle;
  const combined = lists.length > 1;
  for (const { sessions, schedule, mode } of lists) {
    const recommend = mode === 'recommend';
    const topic = schedule.topic ?? '';
    if (schedule.preferenceFilter)
      notes.add(`已按${schedule.preferenceFilter}筛选，具体年代和估价请以拍品图录为准。`);
    if (!sessions.length) {
      if (recommend) notes.add(`目前没有可推荐的${topic}专场。`);
      else if (schedule.remaining) notes.add(`目前没有正在进行或即将开始的${topic}专场。`);
      else notes.add(`没有找到符合条件的${topic}专场。`);
    }
    sessions.forEach((session, i) => {
      const { sessionId } = session;
      const row = schedule.rows[i]!;
      if (!entries.has(sessionId) || recommend)
        entries.set(sessionId, { session, ...row, recommended: recommend });
    });
  }
  if (!entries.size) return { answer: [...notes].join(''), sessions: [] };
  const onlyRecommendations = lists.every((l) => l.mode === 'recommend');
  const title = onlyRecommendations ? '推荐专场' : '专场安排';
  const rows = [...entries.values()];
  if (combined)
    rows.sort(
      (a, b) =>
        Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
        a.session.sessionId.localeCompare(b.session.sessionId),
    );
  const answer = [
    ...notes,
    `${event ? event + ' · ' : ''}${title}（北京时间）`,
    ...rows.map(
      (row, i) => `${i + 1}. ${row.recommended && !onlyRecommendations ? '推荐｜' : ''}${row.text}`,
    ),
  ].join('\n\n');
  return { answer, sessions: rows.map((row) => row.session) };
}

export function formatSchedules(lists: Schedule[]) {
  return projectSchedule(lists).answer;
}

export function asSchedule(result: AgentAnswer): Schedule | undefined {
  const data = 'data' in result && result.data;
  if (data && data.kind === 'session_list' && data.schedule)
    return { ...data, schedule: data.schedule };
}

// An ordinal may cross task boundaries only if one verified schedule was delivered in full.
export function mergedSessionAt(results: AgentAnswer[], content: string, index: number) {
  const schedules = results.map(asSchedule).filter((list): list is Schedule => !!list);
  const id = schedules[0]?.schedule.eventId;
  if (
    !id ||
    schedules.length !== results.length ||
    schedules.some((list) => list.schedule.eventId !== id)
  )
    return;
  const projected = projectSchedule(schedules);
  if (projected.answer === content) return projected.sessions[index];
}

function sectionsFor(results: AgentAnswer[]) {
  const groups = new Map<string, Schedule[]>();
  const chunks: (string | Schedule[])[] = [];
  for (const result of results) {
    const data = asSchedule(result);
    if (data) {
      const key = data.schedule.eventId ?? '';
      let group = groups.get(key);
      if (!group) {
        group = [];
        groups.set(key, group);
        chunks.push(group);
      }
      group.push(data);
    } else chunks.push(result.answer);
  }
  return [
    ...new Set(chunks.map((chunk) => (typeof chunk === 'string' ? chunk : formatSchedules(chunk)))),
  ];
}

// Previews, final messages and a consultation pause use the same visible results.
export function composeAnswer(results: AgentAnswer[], budget = 20000): AgentAnswer {
  const sources = [
    ...new Map(results.flatMap((r) => r.sources).map((s) => [s.id, s])).values(),
  ].slice(0, 50);
  const sections = sectionsFor(results);
  // Keep short answers in full and share the remaining wire budget among longer sections.
  let remaining = budget - 2 * (sections.length - 1);
  const indexes = sections
    .map((_, i) => i)
    .sort((a, b) => sections[a]!.length - sections[b]!.length);
  for (const [i, index] of indexes.entries()) {
    const allowed = Math.floor(remaining / (sections.length - i));
    if (sections[index]!.length > allowed)
      sections[index] = sections[index]!.slice(0, allowed - 1) + '…';
    remaining -= sections[index]!.length;
  }
  return { answer: sections.join('\n\n'), sources, ...combinedFeedback(results) };
}
