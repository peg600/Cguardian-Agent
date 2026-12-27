import { describe, expect, it } from 'vitest'
import { splitAnswerLinks } from '../src/composables/answerLinks'

const path = '/sessions/ax-2026-zz012-034-056'
const url =
  'https://auction.example.com/auctions/item-detail?categoryId=AX-2026-ZZ012-034-056&auctionId=AX-2026-ZZ012&itemCode=1024'

describe('auction answer links', () => {
  it('renders the session and catalogue lot page while leaving the evidence text untouched', () => {
    const answer = '图录号 1024 · 云山客《溪山小景》\n中国书画 · ' + path + '\n画面 · 绘游鱼四尾\n' + url
    expect(splitAnswerLinks(answer).filter(p => p.kind !== 'text' || p.text)).toEqual([
      { kind: 'text', text: '图录号 1024 · 云山客《溪山小景》\n中国书画 · ' },
      { kind: 'session', path },
      { kind: 'text', text: '\n画面 · 绘游鱼四尾\n' },
      { kind: 'lot', href: url, itemCode: '1024' },
    ])
    expect(splitAnswerLinks('目录：' + path + '\n目录 ' + path).filter(p => p.kind === 'session')).toHaveLength(2)
  })

  it.each([
    url.replace('https:', 'http:'),
    url.replace('//auction.', '//invalid@auction.'),
    url.replace('.com/', '.com@other.example/'),
    url.replace('.com/', '.com.example/'),
    url.replace('item-detail', 'redirect'),
    url.replace('ZZ012-034', 'ZZ009-034'),
    url.replace('1024', '-1'),
    url + '&itemCode=123',
    url + '#extra',
    '文字 ' + url,
    '<img src=x onerror=alert(1)>',
    'javascript:alert(1)',
    '目录：/sessions/../unsafe',
  ])('preserves non-catalogue input as text (%#)', text => {
    const parts = splitAnswerLinks(text)
    expect(parts.every(p => p.kind === 'text')).toBe(true)
    expect(parts.map(p => p.kind === 'text' && p.text).join('')).toBe(text)
  })
})
