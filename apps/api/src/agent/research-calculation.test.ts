import { describe, expect, it } from 'vitest';
import { calculationBook, checkNumbers } from './research-calculation.js';
import type { Fact } from './research-contract.js';

const guide = (text: string): Fact => ({
  kind: 'guide',
  title: '费用说明',
  fields: { 资料: text },
});

function session(title: string, count: number, from: string, to: string): Fact {
  return {
    kind: 'session',
    title,
    fields: { 收录件数: String(count), 专场拍卖: from + ' 至 ' + to },
    timing: { start: '2028-04-03T' + from + ':00+08:00', end: '2028-04-03T' + to + ':00+08:00' },
  };
}

function setup(question: string, facts: Fact[]) {
  const book = calculationBook(question, facts);
  return {
    hasResult(result: string, records: number[]) {
      expect(book.calculations).toContainEqual(
        expect.objectContaining({ records, expression: expect.any(String), result }),
      );
    },
    check: (text: string, ids: number[]) => checkNumbers(text, ids, facts, book),
  };
}

describe('evidence-bound calculations', () => {
  it.each([
    ['19,752', '1.25', '246.9'],
    ['544', '0.75', '4.08'],
    ['3150', '2.6', '81.9'],
  ])('applies an evidenced rate to a hypothetical %s yuan base', (base, rate, amount) => {
    const { hasResult, check } = setup('假设落槌价是' + base + '元，佣金多少？', [
      guide('可申请配送。'),
      guide('佣金按落槌价的 ' + rate + '% 计算。'),
    ]);
    hasResult(amount + '元', [2]);
    const answer = '按您假设的价格，佣金为' + amount + '元。';
    expect(check(answer, [2])).toBeNull();
    expect(check(answer, [1])).toBeTruthy();
  });

  it('computes the difference between applicable rates without floating point artifacts', () => {
    const { hasResult, check } = setup('以12000元为例，两种收费的差额呢？', [
      guide('标准费率 2.75%，会员费率 1.25%。'),
    ]);
    hasResult('180元', [1]);
    expect(check('两者相差180元。', [1])).toBeNull();
    expect(check('两者相差180.01元。', [1])).toBeTruthy();
  });

  it('normalizes currency notation while keeping amounts, multipliers and percentages distinct', () => {
    const { hasResult, check } = setup('存入1.25万元，额度是多少？', [
      guide('竞买额度为保证金的 6 倍。'),
    ]);
    hasResult('75000元', [1]);
    for (const value of ['75,000 元', '75000元', '7.5万元']) {
      expect(check('按此金额推算，额度为' + value + '。', [1])).toBeNull();
    }
    expect(check('额度为75000万元。', [1])).toBeTruthy();
    expect(check('费率为6%。', [1])).toBeTruthy();
  });

  it('does not authorize suffixes or move the decimal point in an approved price or rate', () => {
    const { check } = setup('请核对费用。', [guide('最低收费 12,340 元，费率 14.25%。')]);
    expect(check('最低收费1.234万元，费率14.25%。', [1])).toBeNull();
    expect(check('最低收费340元。', [1])).toBeTruthy();
    expect(check('费率4.25%。', [1])).toBeTruthy();
    expect(check('费率1425%。', [1])).toBeTruthy();
  });

  it('does not promote a customer-suggested rate to a verified fee', () => {
    const { check } = setup('如果收取9.75%，640元要交多少？', [guide('费率以专场公告为准。')]);
    expect(check('核实过的收费是62.4元。', [1])).toBeTruthy();
  });

  it('requires both independently numbered session records for a difference', () => {
    const { check, hasResult } = setup('这两个专场在数量和时间上分别相差多少？', [
      session('甲场', 93, '08:20', '09:10'),
      guide('交易说明'),
      session('乙场', 71, '10:17', '12:12'),
    ]);
    hasResult('22件', [1, 3]);
    hasResult('67分钟', [1, 3]);
    for (const sentence of ['相差22件。', '中间相隔67分钟。']) {
      expect(check(sentence, [3, 1])).toBeNull();
      expect(check(sentence, [1, 2])).toBeTruthy();
      expect(check(sentence, [3])).toBeTruthy();
    }
    expect(check('中间相隔22分钟。', [1, 3])).toBeTruthy();
  });

  it('intersects the two intervals rather than subtracting start times', () => {
    const { check, hasResult } = setup('两场同时进行多久？', [
      session('午场', 86, '11:05', '13:15'),
      session('下午场', 91, '12:29', '14:10'),
    ]);
    hasResult('46分钟', [1, 2]);
    expect(check('两场重叠46分钟。', [1, 2])).toBeNull();
    expect(check('两场重叠46分钟。', [1])).toBeTruthy();
  });

  it('does not join pieces of two times or use an unrelated number as an identifier', () => {
    const { check } = setup('请核对图录号和展出时段。', [
      { kind: 'lot', title: '松石', fields: { 图录号: '3672', 创作年份: '1948' } },
      { kind: 'lot', title: '杏林', fields: { 图录号: '1948' } },
      session('展览', 53, '09:05', '11:45'),
    ]);
    expect(check('图录号3672，09:05开始。', [1, 3])).toBeNull();
    expect(check('图录号1948。', [1])).toBeTruthy();
    expect(check('图录号1948。', [2])).toBeNull();
    expect(check('09:05开始。', [1])).toBeTruthy();
    expect(check('09:45开始。', [3])).toBeTruthy();
  });
});

describe('numeric provenance and units', () => {
  it('does not strip decimals as ordinals or let excess precision bypass checks', () => {
    const { check } = setup('', [guide('比例为14.25%，费用5元。'), guide('比例为25%。')]);
    expect(check('14.25% 为标准比例。', [1])).toBeNull();
    expect(check('14.25% 为标准比例。', [2])).toBeTruthy();
    expect(check('0.123456789元', [1])).toBeTruthy();
    expect(check('5天', [1])).toBeTruthy();
  });
  it('distinguishes a business-day deadline from a calendar deadline', () => {
    const { check } = setup('', [guide('14天'), guide('14个工作日')]);
    expect(check('14工作日', [2])).toBeNull();
    expect(check('14个工作日', [1])).toBeTruthy();
    expect(check('14天', [2])).toBeTruthy();
  });
  it('keeps a duration whole when converting hours and minutes', () => {
    const { check } = setup('', [session('甲', 18, '08:10', '09:25')]);
    for (const t of ['75分钟', '1.25小时', '1小时15分钟']) expect(check(t, [1])).toBeNull();
    for (const t of ['1小时', '15分钟', '1小时20分钟']) expect(check(t, [1])).toBeTruthy();
  });
  it('parses one mixed-scale amount, deduplicates equivalent rates and never rounds sub-cent charges', () => {
    const fees = [guide('标准4%，折后3%，其余按4.0%。')];
    const { assumptions, calculations } = calculationBook('1万2千元', fees);
    expect(assumptions).toEqual(['12000元']);
    expect(calculations.filter((c) => c.expression.includes('差额')).map((c) => c.result)).toEqual([
      '120元',
    ]);
    expect(calculationBook('1.03元', fees).calculations).toEqual([]);
    expect(calculationBook('六千四元', fees).assumptions).toEqual(['6400元']);
    expect(calculationBook('六千零四元', fees).assumptions).toEqual(['6004元']);
  });
  it('only reuses an explicit prior operand when uniquely supported by the preceding user and the current plan', () => {
    const facts = [guide('按7倍计算，须按250元的整数倍追加。')];
    const prior = { question: '我想要9000元的额度', objectives: ['测算0.9万元额度'] };
    const follow = (p: typeof prior) => calculationBook('那最低要交多少？', facts, p);
    expect(follow(prior).calculations.map((c) => c.result)).toContain('1500元');
    expect(follow({ ...prior, objectives: ['按40万元测算'] }).assumptions).toEqual([]);
    expect(follow({ ...prior, question: '对比9000元与2000元' }).assumptions).toEqual([]);
    expect(calculationBook('改用3000元', facts, prior).assumptions).toEqual(['3000元']);
  });
});
