import type { Fact } from './research-contract.js';

type Calculation = { records: number[]; expression: string; result: string };
type Book = { assumptions: string[]; calculations: Calculation[] };
type Ratio = { numerator: bigint; denominator: bigint; literal: string };

const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/(?<=\d),(?=\d{3}(?!\d))/gu, '')
    .replace(/(?<![\d.])(?:\d{1,12}[ \t]*[亿万千百十][ \t]*){2,5}(?=元)/gu, (compound) => {
      let upper = 1e12,
        total = 0n;
      for (const m of compound.matchAll(/(\d+)[ \t]*([亿万千百十])/gu)) {
        const place = scale[m[2]!]!;
        const part = BigInt(m[1]!) * BigInt(place);
        if (place >= upper || part >= BigInt(upper)) return compound;
        total += part;
        upper = place;
      }
      return total.toString();
    });
const currency = (cents: bigint) => {
  const v = (cents % 100n).toString().padStart(2, '0').replace(/0+$/u, '');
  return String(cents / 100n) + (v ? '.' + v : '') + '元';
};

function decimal(value: string) {
  const [whole, part = ''] = value.split('.');
  if (!whole || whole.length > 12 || part.length > 6) return;
  return { numerator: BigInt(whole + part), denominator: 10n ** BigInt(part.length) };
}

// Parse quantities only. The planner and reviewer, not this lexer, decide
// whether a policy applies and what the customer is asking about.
const digit: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const scale: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };
function chineseNumber(text: string): number | undefined {
  let result = 0,
    group = 0,
    lastScale = 10000,
    priorGroup = 1e9;
  let value: number | undefined;
  let zero = false;
  for (const c of text) {
    if (digit[c] !== undefined) {
      if (digit[c] === 0) {
        zero = true;
        continue;
      }
      if (value !== undefined) return;
      value = digit[c];
    } else {
      const unit = scale[c];
      if (!unit) return;
      if (unit >= 10000) {
        if (unit >= priorGroup || (!group && value === undefined)) return;
        result += (group + (value ?? 0)) * unit;
        priorGroup = unit;
        lastScale = 10000;
        group = 0;
      } else {
        if (unit >= lastScale || (value === undefined && unit !== 10)) return;
        group += (value ?? 1) * unit;
        lastScale = unit;
      }
      zero = false;
      value = undefined;
    }
  }
  // Colloquial trailing digit, as in 三千五 versus 三千零五.
  const place = group ? lastScale : result ? priorGroup : 1;
  return result + group + (value ?? 0) * (zero ? 1 : Math.max(1, place / 10));
}

// A compound amount is one operand. Refuse ambiguous mixed scales instead
// of treating each part as a separate hypothetical amount.
const malformed = (s: string) =>
  /\d{13}|\d+\.\d{7}|\d\s*[万千百亿]\s*\d|[-−]\s*\d+(?:\.\d+)?\s*[万千百亿]?(?:元|%|倍)/u.test(s);
const units =
  /(\d+(?:\.\d+)?\s*[百千万亿]?|[零〇一二两三四五六七八九十百千万亿]+)[ \t]*(元|倍|%|件|分钟|小时|(?:个)?工作日|天|日|年|个月|月)?/gu;
function quantities(input: string) {
  return Array.from(normalize(input).matchAll(units)).flatMap((m) => {
    const token = m[1]!.trim();
    const factor = scale[token.at(-1)!];
    const isDecimal = token.charCodeAt(0) < 128;
    const v = isDecimal ? decimal(factor ? token.slice(0, -1).trim() : token) : undefined;
    const han = isDecimal ? undefined : chineseNumber(token);
    const d = v
      ? { numerator: v.numerator * BigInt(factor ?? 1), denominator: v.denominator }
      : han !== undefined && Number.isSafeInteger(han)
        ? { numerator: BigInt(han), denominator: 1n }
        : undefined;
    if (!d) return [];
    const raw = m[2] ?? '';
    const unit = raw === '个工作日' ? '工作日' : raw === '日' ? '天' : raw;
    return [
      {
        ...d,
        unit,
        literal: m[0].trim(),
        scaled: !!factor || (!isDecimal && d.numerator >= 100n),
        arabic: isDecimal,
      },
    ];
  });
}

function amounts(input: string, implicit = false) {
  if (malformed(normalize(input))) return [];
  return Array.from(
    new Set(
      quantities(input).flatMap((q) => {
        if (q.unit !== '元' && !(implicit && !q.unit && q.scaled)) return [];
        const value = q.numerator * 100n;
        if (value % q.denominator || value <= 0n || value / q.denominator > 1000000000000n)
          return [];
        return [value / q.denominator];
      }),
    ),
  );
}
const difference = (a: bigint, b: bigint) => (a > b ? a - b : b - a);

// Compute in integer cents with rational multipliers. No floating point
// rounding and no executable expression supplied by a model or a visitor.
function moneyCalculations(
  principals: bigint[],
  f: Fact,
  id: number,
  add: (c: Calculation) => void,
) {
  const source = f.fields.资料 ?? '';
  if (malformed(normalize(source))) return;
  const ratios: Ratio[] = quantities(source)
    .flatMap((q) => {
      if (!q.numerator || (q.unit !== '%' && q.unit !== '倍')) return [];
      return [
        {
          numerator: q.numerator,
          denominator: q.denominator * (q.unit === '%' ? 100n : 1n),
          literal: q.literal,
        },
      ];
    })
    .filter(
      (r, i, all) =>
        all.findIndex(
          (other) =>
            other.literal.endsWith('%') === r.literal.endsWith('%') &&
            other.numerator * r.denominator === r.numerator * other.denominator,
        ) === i,
    )
    .slice(0, 5);
  if (!ratios.length) return;
  const emit = (expression: string, n: bigint) => {
    if (n <= 1000000000000n) add({ records: [id], expression, result: currency(n) });
  };
  const bases = amounts(source).slice(0, 3);
  for (const a of principals) {
    const products: { amount: bigint; percent: boolean }[] = [];
    for (const r of ratios) {
      const n = a * r.numerator;
      if (n % r.denominator === 0n) {
        const b = n / r.denominator;
        emit(currency(a) + ' × ' + r.literal, b);
        if (r.literal.endsWith('%')) emit(currency(a) + ' + ' + currency(b), a + b);
        const percent = r.literal.endsWith('%');
        for (const p of products)
          if (p.percent === percent && p.amount !== b)
            emit(currency(p.amount) + ' 与 ' + currency(b) + ' 的差额', difference(p.amount, b));
        products.push({ amount: b, percent });
      }
      if (!r.literal.endsWith('倍')) continue;
      const inverse = a * r.denominator;
      if (inverse % r.numerator === 0n)
        emit(currency(a) + ' ÷ ' + r.literal, inverse / r.numerator);
      for (const step of bases) {
        const divisor = r.numerator * step;
        const aligned = ((inverse + divisor - 1n) / divisor) * step;
        emit(currency(a) + ' ÷ ' + r.literal + ' 向上取 ' + currency(step) + ' 的整数倍', aligned);
        if ((aligned * r.numerator) % r.denominator === 0n)
          emit(currency(aligned) + ' × ' + r.literal, (aligned * r.numerator) / r.denominator);
      }
    }
  }
}

export function calculationBook(
  question: string,
  facts: Fact[],
  prior?: { question: string; objectives: string[] },
): Book {
  // The plan may resolve a reference, but cannot introduce a new operand.
  // Reuse only an unambiguous value independently present in the last user turn.
  const principal = amounts(question, true).slice(0, 4);
  if (!principal.length && prior && !malformed(normalize(question))) {
    const previous = amounts(prior.question, true);
    if (
      previous.length === 1 &&
      prior.objectives.some((o) => amounts(o, true).includes(previous[0]!))
    )
      principal.push(previous[0]!);
  }
  const calculations: Calculation[] = [];
  const seen = new Set<string>();
  function add(c: Calculation) {
    const key = JSON.stringify(c);
    if (calculations.length >= 60 || seen.has(key)) return;
    seen.add(key);
    calculations.push(c);
  }
  for (const [i, a] of facts.entries()) {
    if (a.kind === 'guide') moneyCalculations(principal, a, i + 1, add);
    if (a.timing) {
      const minutes = (Date.parse(a.timing.end) - Date.parse(a.timing.start)) / 60000;
      if (Number.isSafeInteger(minutes) && minutes >= 0)
        add({ records: [i + 1], expression: '时长', result: minutes + '分钟' });
    }
  }
  for (const [i, a] of facts.entries()) {
    for (const [j, b] of facts.entries()) {
      if (j <= i || a.kind !== b.kind) continue;
      const records = [i + 1, j + 1];
      if (a.timing && b.timing) {
        const start = Math.max(Date.parse(a.timing.start), Date.parse(b.timing.start));
        const end = Math.min(Date.parse(a.timing.end), Date.parse(b.timing.end));
        const minutes = Math.abs(start - end) / 60000;
        if (Number.isSafeInteger(minutes))
          add({ records, expression: start < end ? '重叠' : '间隔', result: minutes + '分钟' });
      }
      for (const [key, unit] of [
        ['收录件数', '件'],
        ['专场数量', '场'],
      ] as const) {
        const x = Number(a.fields[key]),
          y = Number(b.fields[key]);
        if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) continue;
        add({ records, expression: key + '差值', result: Math.abs(x - y) + unit });
        add({ records, expression: key + '合计', result: x + y + unit });
      }
    }
  }
  return { assumptions: principal.map(currency), calculations };
}

// Compare a duration as one quantity. 1 h 15 min is not evidence for 15 min.
function durations(s: string) {
  return s.replace(
    /(\d+(?:\.\d+)?)\s*小时(?:\s*(\d+)\s*分钟)?/gu,
    (full, h: string, m?: string) => {
      const d = decimal(h);
      if (!d || (d.numerator * 60n) % d.denominator || (m && (+m >= 60 || h.includes('.'))))
        return full;
      return String((d.numerator * 60n) / d.denominator + BigInt(m ?? 0)) + '分钟';
    },
  );
}
const clocks = (text: string) =>
  Array.from(
    text.matchAll(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/gu),
    (m) => m[1]!.padStart(2, '0') + ':' + m[2],
  );

function scalar(q: ReturnType<typeof quantities>[number]) {
  // The lexer limits the fractional part to six digits.
  return String((q.numerator * 1000000n) / q.denominator);
}

export function checkNumbers(
  text: string,
  evidence: number[],
  facts: Fact[],
  book: Book,
): string | null {
  const cited = evidence.map((id) => facts[id - 1]);
  if (cited.some((row) => !row)) return '引用了不存在的记录。';
  const source = normalize(
    cited.map((f) => [f!.title, ...Object.values(f!.fields)].join('\n')).join('\n'),
  );
  const supported = book.calculations.filter((c) => c.records.every((id) => evidence.includes(id)));
  const computed = supported.map((c) => c.result).join('\n');
  const prose = normalize(text).replace(/^\s*\d+(?:\.(?!\d)|、)\s*/gmu, '');
  if (malformed(prose)) return '请采用非负、精度明确的完整数值。';
  const times = new Set(clocks(source));
  for (const clock of clocks(prose))
    if (!times.has(clock)) return '时刻 ' + clock + ' 与本段引用不符。';
  for (const m of prose.matchAll(/图录号\s*[:#]?\s*(\d+)/gu)) {
    if (
      !cited.some(
        (f) => f?.fields.图录号 === m[1] || f?.fields.适用?.startsWith('仅图录号 ' + m[1] + '《'),
      )
    )
      return '图录号与本段引用不符。';
  }
  const known = quantities(durations(source) + '\n' + computed);
  const values = new Set(known.map(scalar));
  const typed = new Set(known.map((q) => scalar(q) + q.unit));
  // A list can establish its own length, never the total inventory.
  const byKind = new Map<string, Set<number>>();
  for (const id of evidence) {
    const kind = facts[id - 1]!.kind;
    if (kind === 'guide') continue;
    const group = byKind.get(kind) ?? new Set<number>();
    group.add(id);
    byKind.set(kind, group);
  }
  for (const [kind, ids] of byKind) {
    const n = String(BigInt(ids.size) * 1000000n);
    values.add(n);
    if (kind === 'lot') typed.add(n + '件');
  }
  const inputs = new Set(book.assumptions.flatMap((s) => quantities(s).map(scalar)));
  for (const q of quantities(durations(prose))) {
    const n = scalar(q);
    if (q.unit === '元' || q.unit === '%' || q.unit === '倍') {
      if (
        typed.has(n + q.unit) ||
        (q.unit === '元' &&
          inputs.has(n) &&
          cited.length &&
          supported.some((c) => c.result.endsWith('元')))
      )
        continue;
      return '金额、费率或倍率 ' + q.literal + ' 不在本段资料和计算结果中。';
    }
    if (['工作日', '天', '个月'].includes(q.unit)) {
      if (!typed.has(n + q.unit)) return '日期或期限与资料不符，区分工作日、自然日和月。';
      continue;
    }
    if (q.unit === '分钟' || q.unit === '小时') {
      if (!typed.has(n + q.unit)) return '时长单位或数值与本段依据不符。';
      continue;
    }
    if (!q.arabic && !q.scaled) continue;
    if (
      q.unit === '件' &&
      !typed.has(n + '件') &&
      !cited.some((f) => f?.fields.收录件数 === String(q.numerator) && q.denominator === 1n)
    )
      return '件数与本段引用不符。';
    if (
      !values.has(n) &&
      !(q.scaled && inputs.has(n) && supported.some((c) => c.result.endsWith('元')))
    )
      return '数值 ' + q.literal + ' 缺少本段依据。请检查引用或改用资料及计算表中的数值。';
  }
  return null;
}
