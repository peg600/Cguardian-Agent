import { auctionCategoryLabels, auctionSubjectSchema } from '@auction/contracts';
import { z } from 'zod';

export const city = z.enum(['北京', '上海', '香港']);
const category = z.enum([
  ...auctionSubjectSchema.options,
  ...Object.values(auctionCategoryLabels),
  '书画',
]);
const period = z.enum([
  '唐代',
  '宋代',
  '元代',
  '明代',
  '清代',
  '宋元',
  '明清',
  '清初',
  '清末',
  '民国',
  '近现代',
  '现代',
  '当代',
]);

export const preferencesSchema = z.strictObject({
  city: city.optional(),
  category: category.optional(),
  period: period.optional(),
  budgetMax: z.int().positive().optional(),
});
export type Preferences = z.infer<typeof preferencesSchema>;

const scale: Record<string, number> = {
  百: 100,
  千: 1000,
  万: 10000,
  百万: 1000000,
  千万: 10000000,
};
function budget(text: string) {
  const match =
    /^(?:我的?)?预算(?:上限)?(?:是|为|在|改成|改为|调整为|不超过|最多|控制在)?(?:人民币|¥)?(\d{1,6}(?:\.\d{1,2})?|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])(百万|千万|万|千|百)?元?(?:以内|以下)?$/u.exec(
      text,
    );
  if (!match) return;
  const digits = '零一二三四五六七八九';
  const amount = match[1]!.replace('两', '二');
  let value = Number(amount);
  if (amount.includes('十')) {
    const [tens, units] = amount.split('十');
    value = digits.indexOf(tens || '一') * 10 + digits.indexOf(units || '零');
  } else if (Number.isNaN(value)) value = digits.indexOf(amount);
  const yuan = value * (match[2] ? scale[match[2]]! : 1);
  if (Number.isSafeInteger(yuan) && yuan > 0) return yuan;
}

const fields: Record<string, keyof Preferences> = {
  城市: 'city',
  品类: 'category',
  类别: 'category',
  年代: 'period',
  时期: 'period',
  预算: 'budgetMax',
};
function declaration(text: string): Preferences | undefined {
  const cancel =
    /^(?:我的?)?(?:取消(城市|品类|类别|年代|时期|预算)(?:限制|偏好)?|(城市|品类|类别|年代|时期|预算)(?:不限|不限制|没有限制))$/u.exec(
      text,
    );
  if (cancel) {
    const field = fields[cancel[1] ?? cancel[2]!]!;
    return { [field]: undefined };
  }
  const budgetMax = budget(text);
  if (budgetMax) return { budgetMax };
  const match =
    /^(?:我的?)?(?:(?:以后|一直|长期|主要|比较|更)?(?:只考虑|只看|优先考虑|偏好|偏爱|喜欢|只关注|关注)|(城市|品类|类别|年代|时期)(?:偏好)?(?:是|为|改成|改为|换成)|(?:说错了|记错了|更正一下)(?:改成|改为|是))(.+)$/u.exec(
      text,
    );
  if (!match) return;
  const field = match[1] && fields[match[1]];
  const value = match[2]!.replace(/的?(?:拍卖会|拍品|拍场|专场)$/u, '');
  const location = city.safeParse(value);
  if (location.success && (!field || field === 'city')) return { city: location.data };
  if (field === 'city') return;
  const era = period.options.find((p) => value.startsWith(p));
  if (era === value && (!field || field === 'period')) return { period: era };
  if (field === 'period') return;
  const subject = category.safeParse(value);
  if (subject.success) return { category: subject.data };
  if (!era) return;
  const item = category.safeParse(value.slice(era.length));
  if (item.success) return { period: era, category: item.data };
}

// Commit only unambiguous declarations. A one-off search or quoted example must not
// become a lasting preference just because it mentions a city, style or price.
function parsePreferenceChange(previous: Preferences, message: string) {
  const text = message
    .normalize('NFKC')
    .replace(/\s+/gu, '')
    .replace(/[。!]+$/u, '');
  if (/^(?:请)?(?:清空|删除|忘掉|忘记|取消|重置)(?:我的?)?(?:所有|全部|之前的)?偏好$/u.test(text))
    return { next: {}, standalone: true };
  const changes: Preferences = {};
  const clauses = text.replace(/((?:我)?(?:说错了|记错了|更正一下)),/gu, '$1').split(/[,;。]/u);
  const last = clauses.at(-1)!;
  const hasQuery =
    clauses.length > 1 &&
    (/^(?:请问)?(?:最近|近期|现在)?(?:有哪些|有没有|有什么|有无)(?:合适|适合我|相关|推荐|可推荐)?的?(?:专场|拍场|拍卖会|拍品|推荐)?(?:吗|呢)?\??$/u.test(
      last,
    ) ||
      /^(?:请)?(?:给我|帮我)?推荐(?:一下|几个|几件|几场)?(?:专场|拍场|拍卖会|拍品)?(?:吧|吗)?\??$/u.test(
        last,
      ));
  if (hasQuery) clauses.pop();
  for (const clause of clauses) {
    const patch = declaration(clause);
    if (!patch || Object.keys(patch).some((key) => Object.hasOwn(changes, key))) return;
    Object.assign(changes, patch);
  }
  const next = { ...previous, ...changes };
  for (const key of Object.keys(next) as (keyof Preferences)[]) {
    if (next[key] === undefined) delete next[key];
  }
  return { next, standalone: !hasQuery };
}

export function updatePreferences(previous: Preferences, message: string): Preferences {
  return parsePreferenceChange(previous, message)?.next ?? previous;
}

export function asksForPreferredSessions(message: string) {
  return /^(?:请)?(?:按|按照|根据)我的?(?:收藏|拍卖)?(?:偏好|喜好)(?:帮我|给我)?推荐(?:一下|几个|几场)?(?:专场|拍场)[。！？?!]?$/u.test(
    message.trim(),
  );
}

function asksAboutPreferences(message: string) {
  return /^(?:你还记得|还记得|请问)?我的(?:拍卖|收藏)?偏好(?:是什么|有哪些|吗)?[?？。]?$/u.test(
    message.trim(),
  );
}

// Suppress the whole previous exchange, including mixed questions, after a
// preference has been corrected or cleared. Only the current state is authoritative.
export function isPreferenceExchange(message: string) {
  return (
    asksAboutPreferences(message) ||
    asksForPreferredSessions(message) ||
    !!parsePreferenceChange({}, message)
  );
}

// A preference acknowledgement cannot create a booking or imply that a price was checked.
export function preferenceReply(saved: Preferences, message: string) {
  if (asksForPreferredSessions(message) && !saved.city && !saved.category)
    return '您希望看哪个城市或哪类专场？';
  const recall = asksAboutPreferences(message);
  const change = parsePreferenceChange(saved, message);
  if (!recall && !change?.standalone) return;
  const { city, category, period, budgetMax }: Preferences = change?.next ?? saved;
  const parts = [city, period, category, budgetMax && `预算上限 ${budgetMax} 元`].filter(Boolean);
  if (!parts.length) return recall ? '这次对话还没有记录您的偏好。' : '已清空本次对话的偏好。';
  return `本次对话中，您的偏好为${parts.join('、')}。`;
}
