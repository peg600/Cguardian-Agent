import { type LotRow } from '@auction/contracts';

type Passage = LotRow['passages'][number];

const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');

// A search hint can be a phrase. Strip only the request framing, keeping
// multi-character subjects intact (e.g. 金鱼 must not be reduced to 鱼).
export function subjectKeywords(hint: string) {
  const cleaned = hint
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?:适合|送给|用来|作为).+$/u, '')
    .replace(
      /书画作品|绘画作品|中国书画|国画作品|书画|绘画|国画|画作|画幅|作品|题材|主题|元素|画面|拍品|相关/gu,
      ' ',
    )
    .replace(/(?:以|带有|包含|描绘|描写|画有|画着|绘有|绘着|带着|出现|为主|为|关于)/gu, ' ');
  // Distinguish jointly requested subjects from synonymous retrieval hints.
  const groups = cleaned.split(/和|与|以及|同时|并且/gu);
  return groups
    .map((group) => [
      ...new Set(
        group
          .split(/[\s，,、。；;！!？?（）()「」“”《》：:]+|或者|或|的/gu)
          .map((term) => term.replace(/^(?:有|含|画|绘|带)/u, '').replace(/(?:类|图案|画)$/u, ''))
          .filter(
            (term) =>
              term && !/^(?:推荐|希望|想要|喜欢|适合|可以|一幅|一件|看点|风格|故事)$/u.test(term),
          ),
      ),
    ])
    .filter((group) => group.length);
}

const negative =
  /(?:没有|未见|未绘|未画|并无|不画|不绘|不含|未出现|未描绘|缺少|并非|无)[^，。；、,;]{0,12}$/u;

function asserts(text: string, term: string) {
  const fragment = normalized(text);
  const offset = fragment.indexOf(term);
  return offset >= 0 && !negative.test(fragment.slice(0, offset));
}

// Semantic rank chooses candidates, never proves a subject. Keep the full
// supporting quotation and any adjacent limitation together.
export function catalogueHighlights(doc: LotRow, subjects: string[][]): string[] {
  const evidence = doc.passages.filter(
    (p) => (p.kind === 'depiction' || p.kind === 'description') && p.quote.length <= 400,
  );
  const limits = doc.passages.filter((p) => p.kind === 'negation');
  const support = new Set<string>();
  for (const alternatives of subjects) {
    const line = evidence.find((p) =>
      alternatives.some(
        (term) => asserts(p.quote, term) && !limits.some((n) => normalized(n.quote).includes(term)),
      ),
    );
    if (!line) return [];
    support.add(line.quote);
  }
  if (!support.size || support.size > 3) return [];
  for (const p of limits) if (p.quote.length <= 200) support.add(p.quote);
  return [...support].slice(0, 3);
}

const ageOnly = /^[约時时年齢龄岁壽寿零〇一二三四五六七八九十百两\d\s。]+$/u;
const quoted = (text: string) => '“' + text.trim().replace(/。$/u, '') + '”';
export function reason(highlights: string[]) {
  return '图录中写有' + highlights.map(quoted).join('、') + '。';
}

export function describeLot(doc: LotRow, question: string) {
  const lines: string[] = [];
  const interests: Passage['kind'][] = [];
  if (/来源|来历|流传|出处|征集|来自|家属|收藏|旧藏|递藏|藏家|归属|经手/u.test(question))
    interests.push('provenance');
  if (/上款|赠给|题赠|送给/u.test(question)) interests.push('dedicatee');
  if (/题识|题跋|落款|款识/u.test(question)) interests.push('inscription');
  if (/印鉴|钤印|印章/u.test(question)) interests.push('seal');
  if (/年龄|年纪|多大|几岁|高寿/u.test(question)) interests.push('age');
  if (/几条|几尾|几只|多少|数量|画了|画的什么|画面|内容|看点|题材/u.test(question))
    interests.push('depiction');
  const priority = (p: Passage) => (interests.includes(p.kind) ? 0 : 1);
  const passages = [...doc.passages].sort((a, b) => priority(a) - priority(b));
  let left = 8500;
  const seen = new Set<string>();
  for (const { kind, quote } of passages) {
    if (seen.has(quote)) continue;
    seen.add(quote);
    if (quote.length > left) {
      lines.push('其余内容请查阅原始图录。');
      break;
    }
    if (kind === 'age' && ageOnly.test(quote)) {
      if (interests.includes('age')) {
        const ageNote = '图录提到' + quoted(quote) + '，但没有明确说明指的是谁。';
        lines.push(ageNote);
        left -= ageNote.length;
      }
      continue;
    }
    const line = quote.trim().replace(/([^。！？])$/u, '$1。');
    lines.push(line);
    left -= line.length + 1;
  }
  if (
    doc.passages.some((p) => p.kind === 'dedicatee') &&
    /旧藏|收藏者|所有权|持有|藏家|递藏|归属|原主|所有人/u.test(question)
  ) {
    lines.push('上款只能说明题赠关系。仅凭上款不能认定作品的收藏归属。');
  }
  if (!lines.length) lines.push('目前仅有作品的目录信息，暂无可核对的图录正文。');
  else if (interests.includes('provenance') && !passages.some((p) => p.kind === 'provenance'))
    lines.push('现有图录没有单独注明来源。');
  if (/价格|估价|成交|落槌|多少钱|卖了多少|起拍价|拍了多少|预算/u.test(question))
    lines.push('当前收录的目录没有可核对的价格，请以官网记录为准。');
  return lines.join('');
}
