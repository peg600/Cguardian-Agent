export type SessionWindow = {
  from?: number | undefined;
  until?: number | undefined;
  match: 'overlap' | 'start' | 'fit';
};

// Minutes from Beijing midnight. A window that wraps around midnight
// belongs to the calendar date on which the visitor's window starts.
const periods = {
  凌晨: [0, 6],
  早上: [6, 12],
  早晨: [6, 12],
  上午: [6, 12],
  中午: [11, 14],
  下午: [12, 18],
  傍晚: [17, 19],
  晚上: [18, 24],
  夜间: [18, 24],
} as const;
type Period = keyof typeof periods;
const numeral = String.raw`(?:\d{1,2}|[零一二三四五六七八九十]{1,3})`;
const period = Object.keys(periods).join('|');
const clock = new RegExp(
  String.raw`(?<!\d)(${period})?\s*(${numeral})\s*(?::\s*(\d{1,2})|(?:点(?:钟)?|时(?!间|候|段|区|差))(?:\s*(半|一刻|三刻|${numeral})分?)?)`,
  'gu',
);
const shortRange = new RegExp(
  String.raw`(?<![:\d])(${numeral})\s*([-~至到–—])(?=\s*(?:${period})?\s*${numeral}\s*[点时])`,
  'gu',
);

function number(token: string): number {
  const digits = token.replace(/[零一二三四五六七八九]/gu, (d) =>
    String('零一二三四五六七八九'.indexOf(d)),
  );
  if (!digits.includes('十')) return Number(digits);
  const [tens, ones] = digits.split('十');
  return Number(tens || '1') * 10 + Number(ones || '0');
}

function readClock(hit: RegExpMatchArray, prior?: number) {
  let h = number(hit[2]!);
  const token = hit[3] ?? hit[4] ?? '0';
  const m = token === '半' ? 30 : token === '一刻' ? 15 : token === '三刻' ? 45 : number(token);
  if (h > 24 || m > 59 || (h === 24 && m)) return;
  const part = hit[1] as Period | undefined;
  if ((part === '凌晨' || part === '晚上') && h === 12) h = 0;
  else if (h < 12 && part && periods[part][0] >= 11 && (part !== '中午' || h < 6)) h += 12;
  else if (h > 0 && h < 12 && !part && prior !== undefined && prior >= 10 * 60) {
    // In “下午两点到五点” the second clock inherits the afternoon.
    const minutes = h * 60 + m;
    if (minutes <= prior && minutes + 720 > prior) h += 12;
  }
  return h * 60 + m;
}

export function parseSessionWindow(text: string): SessionWindow | undefined {
  const input = text
    .normalize('NFKC')
    .replace(/一点(?:儿|点)|[早晚多快慢少长短远近贵有买带看添挑做省]一点/gu, '')
    .replace(/两/gu, '二')
    .replace(/〇/gu, '零')
    .replace(/(?:星期|礼拜|周)[一二三四五六日天]/gu, ' ')
    .replace(/[今明昨后]晚(?!上)/gu, '晚上')
    .replace(/[今明昨后]早(?!上|晨)/gu, '早上')
    .replace(/([早晚])场/gu, '$1上场')
    .replace(shortRange, '$1点$2');
  const match = /完整|全程|从头|看完|听完|之前结束|前结束/u.test(input)
    ? 'fit'
    : /开拍|开场|开始|起拍/u.test(input.replace(/(?:什么时候|几点)(?:开拍|开场|开始)/gu, ''))
      ? 'start'
      : 'overlap';
  const [first, second] = input.matchAll(clock);
  if (!first) {
    const part = input.match(new RegExp(period, 'u'))?.[0] as Period | undefined;
    if (!part) return;
    const [from, until] = periods[part];
    return { from: from * 60, until: until * 60, match };
  }
  const from = readClock(first);
  if (from === undefined) return;
  const endOfFirst = first.index! + first[0].length;
  const rest = input.slice(endOfFirst);
  if (second) {
    const between = input.slice(endOfFirst, second.index).trim();
    const after = input.slice(second.index! + second[0].length).trim();
    if (
      /^(?:[-~–—]|(?:开始|以?后|一直)?(?:到|至)(?:次日)?|到(?:场|达)?,?)$/u.test(between) ||
      /^(?:之间|(?:[以之]?前)?(?:必须|需要|就)?(?:要走|得走|离场|离开))/u.test(after)
    ) {
      const until = readClock(second, between.endsWith('次日') ? undefined : from);
      if (until === undefined || from === until || from === 1440) return;
      return { from, until: until || 1440, match };
    }
    return;
  }
  if (
    /^\s*整?(?:[以之]?前|为止|截止|就要走|离场|离开)/u.test(rest) ||
    /(?:最迟|最晚|不晚于|截至|截止到)\s*$/u.test(input.slice(0, first.index))
  ) {
    return from || first[1] === '晚上' ? { until: from || 1440, match } : undefined;
  }
  if (from === 1440) return;
  if (match === 'start' && /^\s*(?:整|准时|就)?(?:开拍|开场|开始|起拍)/u.test(rest))
    return { from, until: from + 1, match };
  return { from, match };
}
