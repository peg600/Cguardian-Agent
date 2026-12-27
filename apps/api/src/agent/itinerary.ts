import type { AgentAnswer } from './ports.js';
import { wantsComparison } from './catalogue-context.js';
import { parseSessionWindow } from '../tools/session-window.js';

const localDay = (ms: number) => new Date(ms + 28800000).toISOString().slice(0, 10);
const dayTerms = new Map([
  ['今天', 0],
  ['今日', 0],
  ['明天', 1],
  ['明日', 1],
  ['后天', 2],
  ['后日', 2],
  ['大后天', 3],
]);
function previewDays(input: string, now: number, start: number, end: number) {
  const offsets = new Set(
    [...input.matchAll(/今天|今日|明天|明日|大后天|后天|后日/gu)].map((m) => dayTerms.get(m[0])!),
  );
  if (!offsets.size || /从|至|到[今明后]|之前|以后|之后|以下|以前/u.test(input)) return;
  const choices = [...offsets].sort().map((d) => now + d * 86400000);
  const available = choices.filter((day) => {
    const midnight = Date.parse(localDay(day) + 'T00:00:00+08:00');
    return Math.max(start, midnight, now) < Math.min(end, midnight + 86400000);
  });
  const label = (days: number[]) => days.map((day) => date.format(day)).join('、');
  if (!available.length)
    return (
      label(choices) +
      '没有可看的预展。该拍卖会预展' +
      (end <= now
        ? '已于' + date.format(end - 1) + '结束'
        : '安排在' + date.format(start) + '至' + date.format(end - 1))
    );
  return label(available) + '在预展开放日期内，具体开放时段请看下方安排';
}
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'long',
  day: 'numeric',
});
const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', weekday: 'long' });
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function rowsFor(result: AgentAnswer, preview: boolean) {
  if (
    !('data' in result) ||
    result.data.kind !== 'session_list' ||
    result.data.ambiguous ||
    result.data.lots
  )
    return [];
  const { sessions, schedule, timing } = result.data;
  return sessions.flatMap((session, i) => {
    const row = schedule?.rows[i] ?? timing;
    if (!row?.endsAt) return [];
    const actual = preview ? timing?.preview : row;
    if (!actual?.endsAt) return [];
    const start = Date.parse(actual.startsAt);
    const end = Date.parse(actual.endsAt);
    if (start >= end) return [];
    return [
      {
        id: session.sessionId,
        title: session.title.split('——')[0],
        city: row.city,
        hall: row.hall,
        start,
        end,
      },
    ];
  });
}

function interval(minutes: number) {
  const hour = Math.floor(minutes / 60);
  return [hour ? hour + ' 小时' : '', minutes % 60 ? (minutes % 60) + ' 分钟' : '']
    .filter(Boolean)
    .join(' ');
}

// Never use the times in the dialogue or a model-generated time as evidence.
export function itinerary(question: string, results: AgentAnswer[], now = Date.now()) {
  if (/提货|付款|登记|取货|交割/u.test(question)) return;
  if (/同一?(?:个)?(?:场|专场|拍场|作者|画家)|也在|同场/u.test(question)) {
    const lots = results.flatMap((r) =>
      'data' in r && r.data.kind === 'session_list' && r.data.mode === 'detail' && !r.data.ambiguous
        ? (r.data.lots ?? [])
        : [],
    );
    if (lots.length === 2 && lots[0]!.lotId !== lots[1]!.lotId && !/作者|画家/u.test(question))
      return lots[0]!.sessionId === lots[1]!.sessionId
        ? '两件作品收录在同一专场'
        : '两件作品分属不同专场';
  }
  const preview =
    /预展/u.test(question) && !/正式拍卖|只看预展|不要预展|不想看预展/u.test(question);
  const byId = new Map(results.flatMap((r) => rowsFor(r, preview)).map((row) => [row.id, row]));
  const sorted = [...byId.values()].sort((a, b) => a.start - b.start);
  if (!sorted.length) return;
  const first = sorted[0]!;
  const truncated = results.some(
    (r) =>
      'data' in r && r.data.kind === 'session_list' && (r.data.total ?? 0) > r.data.sessions.length,
  );
  if (truncated) return;
  if (preview) {
    if (!wantsComparison(question)) {
      if (!sorted.every((r) => r.start === first.start && r.end === first.end)) return;
      return previewDays(question, now, first.start, first.end);
    }
    if (sorted.length !== 2) return '还需要核实两个专场各自的预展时间';
    const second = sorted[1]!;
    const overlap = Math.ceil((Math.min(first.end, second.end) - second.start) / 60000);
    return overlap > 0 ? '两场预展有 ' + interval(overlap) + '的时间重叠' : '两场预展的时间不重叠';
  }
  if (wantsComparison(question) && !/错过/u.test(question)) {
    if (
      /同一?天|同一?日|一天内|一天看完/u.test(question) &&
      sorted.length >= 2 &&
      results.every((r) => !('outcome' in r) || r.outcome === 'answered')
    ) {
      const days = new Set(sorted.map((r) => localDay(r.start)));
      if (days.size !== 1) return '这些专场的开拍日期不同，无法在同一天看完';
      const clash = sorted.some((r, i) => i > 0 && sorted[i - 1]!.end > r.start);
      const cities = new Set(sorted.map((r) => r.city));
      return (
        '这些专场都在' +
        date.format(first.start) +
        '开拍，' +
        (clash
          ? '部分时间重叠'
          : cities.size > 1
            ? '地点不在同一城市，需核对路程时间'
            : '时间不重叠') +
        '。开拍顺序为' +
        sorted.map((r) => '「' + r.title + '」').join('、')
      );
    }
    if (sorted.length !== 2 || results.some((r) => 'outcome' in r && r.outcome !== 'answered'))
      return '要比较时间，还需要明确您想对比的两个专场';
    const second = sorted[1]!;
    const gap = Math.floor((second.start - first.end) / 60000);
    const overlap = Math.ceil((Math.min(first.end, second.end) - second.start) / 60000);
    const transfer = first.city !== second.city ? '，两场不在同一城市，请另留路程时间' : '';
    if (gap < 0) return '两场有 ' + interval(overlap) + '的时间重叠，无法全程参加两场';
    if (gap === 0) return '两场时间紧挨着，没有预留转场时间' + transfer;
    return (
      '两场时间不冲突。「' +
      first.title +
      '」在 ' +
      time.format(first.end) +
      ' 结束，到「' +
      second.title +
      '」开拍相隔 ' +
      interval(gap) +
      transfer
    );
  }
  if (
    sorted.length === 1 &&
    /车程|路程|下车|出站|打车|地铁|公交|飞机|交通|驾车|路况/u.test(question)
  ) {
    const demo = results.some((r) => r.answer.includes('虚构地址'));
    return (
      (demo ? '下列地址为演示数据，不能用于导航。' : '') +
      '仅凭开拍时间无法确定能否赶到，请核实正式地址、查询实时路线并预留入场时间'
    );
  }
  if (sorted.length === 1 && /周几|星期几|礼拜几/u.test(question)) {
    return (
      date.format(first.start) +
      '是' +
      weekday.format(first.start) +
      '，' +
      time.format(first.start) +
      ' 开拍' +
      (first.hall ? '，地点在 ' + first.hall : '')
    );
  }
  if (
    sorted.length > 1 &&
    /先去|最早|最晚|早一?点|晚一?点|先开|哪个.*先|哪个.*早/u.test(question)
  ) {
    const late = /最晚|晚一?点/u.test(question);
    const item = late ? sorted.at(-1)! : first;
    if (sorted.filter((s) => s.start === item.start).length === 1)
      return (
        '按开拍时间，' +
        (item.city ?? '') +
        '的「' +
        item.title +
        '」' +
        (late ? '最晚' : '最早') +
        '，' +
        date.format(item.start) +
        ' ' +
        time.format(item.start) +
        ' 开拍'
      );
  }
  const upcoming = sorted.find((s) => s.start > now);
  const past = sorted.filter((s) => s.end <= now);
  if (past.length === 1 && upcoming && /来得及|下一|还有|错过|赶上|之后/u.test(question))
    return (
      (past[0]!.city ?? '') +
      '的「' +
      past[0]!.title +
      '」已经结束。接下来可以关注' +
      date.format(upcoming.start) +
      (upcoming.city ?? '') +
      '的「' +
      upcoming.title +
      '」'
    );
  if (sorted.length === 1 && parseSessionWindow(question) && first.end > now) {
    return (
      date.format(first.start) +
      '可关注「' +
      first.title +
      '」，' +
      time.format(first.start) +
      ' 开拍' +
      (first.hall ? '，地点在 ' + first.hall : '')
    );
  }
  const days = new Set(sorted.map((r) => date.format(r.start)));
  if (days.size === 1 && /哪天|几号|哪一?日|正式拍卖|哪一天|行程/u.test(question))
    return '所查专场的正式拍卖在' + [...days][0];
}
