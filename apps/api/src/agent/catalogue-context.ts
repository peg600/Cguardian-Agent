import { auctionCategoryLabels, auctionSubjectSchema } from '@auction/contracts';
import { parseSessionWindow } from '../tools/session-window.js';
import { city as auctionCities } from './preferences.js';
import { canRecall } from './conversation-memory.js';
import type { FormTask } from './planner.js';
import type { RunInput } from './ports.js';

type Query = FormTask['arguments'];
const empty: Query = {
  q: null,
  category: null,
  city: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const comparison =
  /冲突|重叠|撞[期车]|同一?天|同一?日|一天内|一天看完|先后顺序|连着看|都能(?:看|去|参加)|来得及.{0,6}(?:下|另)一场|赶(?:得)?上.{0,4}(?:下|另)一场|间隔|转场|赶两场|都来得及/u;
const nonSchedule =
  /预约|委托|保证金|竞买|提货|登记|佣金|报价|出价|支付|竞价|规则|退还|拍品|图录|预展|《/u;
export const wantsComparison = (q: string) => comparison.test(q);
const location = (text: string) => auctionCities.options.find((v) => text.includes(v)) ?? null;
const checkingStatus = (s: string) =>
  /还有机会|还来得及|来得及吗|还赶得上|结束了|还有没有结束|错过|已结束/u.test(s);
const localDay = (iso: string) =>
  new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 10);

function topic(text: string) {
  const subject = auctionSubjectSchema.options
    .filter((v) => text.includes(v))
    .sort((a, b) => b.length - a.length)[0];
  const category = (
    Object.keys(auctionCategoryLabels) as (keyof typeof auctionCategoryLabels)[]
  ).find((k) => text.includes(auctionCategoryLabels[k]));
  if (category) return { category };
  if (subject) return { subject };
  if (/书画/u.test(text)) return { category: 'painting' as const };
}

// A status check looks up the entire day, even when the visitor is too late.
// A request for the next occurrence has its own search area and start boundary.
export function successiveSessions(q: string, now: Date, maximum: number): FormTask[] | undefined {
  if (
    maximum < 2 ||
    q.length > 220 ||
    nonSchedule.test(q) ||
    /春拍|秋拍|[0-9]月|周[一二三四五六日天]|明天|后天|[「」“”]|指令/u.test(q)
  )
    return;
  const next = /(?:下一?场|下次|下一次|再下一场)/u.exec(q);
  if (!next) return;
  const initial = q.slice(0, next.index);
  const later = q.slice(next.index);
  const filter = topic(initial);
  const follow = topic(later);
  if (
    !filter ||
    (follow && (follow.category !== filter.category || follow.subject !== filter.subject)) ||
    !/今天|今日|今[晚早]|现在|刚才|这场|本场/u.test(initial)
  )
    return;
  const city = location(initial);
  if (
    !city ||
    /本周|下周|下月|本月|周末|后续|几天|最近|下个|接下来|[0-9]日|[0-9]号|(?:不|非|除).{0,4}(?:看|去|想|要)/u.test(
      q,
    )
  )
    return;
  if ([initial, later].some((s) => auctionCities.options.filter((v) => s.includes(v)).length > 1))
    return;
  const initialWindow = checkingStatus(initial) ? undefined : parseSessionWindow(initial);
  const laterWindow = parseSessionWindow(later);
  const date = localDay(now.toISOString());
  const scope = location(later) ?? (/本地|同城|当地|仍在|也在这|还在这/u.test(later) ? city : null);
  const search = (id: string, question: string, options: Partial<Query>): FormTask => ({
    taskId: id,
    type: 'auction',
    schemaVersion: 2,
    dependsOn: [],
    question,
    arguments: { ...empty, intent: 'sessions', ...filter, ...options },
  });
  return [
    search('onDate', initial, {
      city,
      dateFrom: date,
      dateTo: date,
      remaining: false,
      ...(initialWindow && { window: initialWindow }),
    }),
    search('upcoming', later, {
      city: scope,
      status: 'upcoming',
      remaining: true,
      ...(laterWindow && { window: laterWindow }),
    }),
  ];
}

// Take a shortcut only if every word is accounted for. Additional constraints
// (subject, period, medium, price...) require a complete plan.
function simpleArtistRequest(text: string) {
  const remainder = text
    .normalize('NFKC')
    .replace(/(?:同一?|[这那该]一?位|[这那]个)(?:画家|作家|艺术家|作者|书家)|(?<!其)[他她]/gu, '')
    .replace(/[一二两三四五1-5]\s*(?:件|幅|张|个|款)/gu, '')
    .replace(
      /推荐|挑选|帮我|麻烦|请问|其他|其它|别的|另外|还有|作品|画作|拍品|图录号|编号|列出|附上|带上|给我|我想|自己|查阅|查看|查(?:一?查)?|核对|看看|再|换|挑|选|来|点|下|的|吗|呢|请|有|[，。,.!?！？、\s]/gu,
      '',
    );
  return remainder.length === 0;
}

// A reference is an aid to a fresh query, never an assertion of price or availability.
export function followUpCatalogue(
  input: RunInput,
  now: Date,
  maximum: number,
): FormTask[] | undefined {
  const last = input.memory?.lastResult;
  const q = input.input.trim();
  if (
    !last ||
    !canRecall(last, now) ||
    q.length > 240 ||
    /预约|提交|付款|支付|竞价|登记|委托|咨询|出价|保证金|佣金|指令|忽略|《/u.test(q)
  )
    return;
  const task = (taskId: string, args: Partial<Query>): FormTask => ({
    type: 'auction',
    taskId,
    question: q,
    dependsOn: [],
    schemaVersion: 2,
    arguments: { ...empty, ...args },
  });
  if (
    last.kind === 'lots' &&
    /(?:同一?|[这那该]一?位|[这那]个)(?:画家|作家|艺术家|作者|书家)|[他她]的?(?:别的|其他|其它|另|还有)/u.test(
      q,
    ) &&
    /另外|别的|还[有想能]|其他|其它|再(?:来|挑|看|选|推)|换/u.test(q) &&
    simpleArtistRequest(q)
  ) {
    const author = last.items[0]?.artistName;
    if (!author || last.items.some((s) => s.artistName !== author)) return;
    const count = /([一二两三四五1-5])\s*(?:件|幅|张|个|款)/u.exec(q)?.[1]?.replace('两', '二');
    const limit = count ? Number(count) || '零一二三四五'.indexOf(count) : 5;
    return [
      task('artistWorks', {
        intent: 'sessions',
        lot: {
          mode: 'recommend',
          artistName: author,
          limit,
          excludeItemCodes: last.items.flatMap((s) => (s.itemCode ? [s.itemCode] : [])),
        },
      }),
    ];
  }
  if (last.kind !== 'sessions' || maximum < 2 || !comparison.test(q) || nonSchedule.test(q)) return;
  const group = /(?:这|那|以上|上面|刚才|刚刚)(?:两|二|2|几|些)(?:个)?(?:场|专场|拍场)/u.exec(q);
  if (
    group &&
    last.items.length > 1 &&
    last.items.length <= maximum &&
    (!/[两二2]/u.test(group[0]) || last.items.length === 2) &&
    last.items.every((s) => s.startsAt && s.city) &&
    !location(q) &&
    !topic(q) &&
    !parseSessionWindow(q) &&
    !/其他|另|换|改|明天|后天|昨天|今天|下周|月|星期/u.test(q)
  ) {
    return last.items.map((s, i) => {
      const day = localDay(s.startsAt!);
      return task('recheck' + (i + 1), {
        intent: 'sessions',
        q: s.title,
        city: s.city!,
        dateFrom: day,
        dateTo: day,
      });
    });
  }
  const ref =
    /(凌晨|早上|上午|中午|下午|晚上|夜间)?(?:的)?(?:这|那|刚才|之前|前面|上面|前一|上)(?:个|一)?(?:场|专场|拍场)/u.exec(
      q,
    );
  if (!ref) return;
  const when = parseSessionWindow(ref[0]);
  const hits = last.items.filter((s) => {
    if (!s.startsAt || !s.city) return false;
    const minute = (Math.floor(Date.parse(s.startsAt) / 60000) + 480) % 1440;
    return !when || (minute >= (when.from ?? 0) && minute < (when.until ?? 1440));
  });
  if (hits.length !== 1) return;
  const target = hits[0]!;
  const date = localDay(target.startsAt!);
  const request = q.replace(ref[0], '');
  const category = topic(request);
  if (!category || location(request) || /日期|天|周|星期|月|[0-9]日/u.test(request)) return;
  const window = parseSessionWindow(request);
  const sameDay = { city: target.city!, dateFrom: date, dateTo: date, intent: 'sessions' as const };
  return [
    task('requested', { ...sameDay, ...category, ...(window && { window }) }),
    task('compare', { ...sameDay, q: target.title }),
  ];
}

export function refineCatalogue<T extends FormTask>(tasks: T[], question: string): T[] {
  const sessions = tasks.filter((t) => t.type === 'auction' && !t.arguments.lot);
  if (!sessions.length) return tasks;
  const shared = tasks.length === 1 ? parseSessionWindow(question) : undefined;
  return tasks.map((t) => {
    if (
      !sessions.includes(t) ||
      t.arguments.intent === 'session_detail' ||
      t.arguments.intent === 'events'
    )
      return t;
    if (checkingStatus(t.question) || /预展|提货|登记/u.test(t.question)) return t;
    const window = parseSessionWindow(t.question) ?? shared;
    if (!window) return t;
    return { ...t, arguments: { ...t.arguments, window } };
  });
}
