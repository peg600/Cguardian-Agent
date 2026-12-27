import { describe, expect, it } from 'vitest';
import { parseSessionWindow } from './session-window.js';

describe('local schedule windows', () => {
  it.each([
    ['我下午三点半才能到会场', { from: 930, match: 'overlap' }],
    ['周三上午十一点一刻开拍的', { from: 675, until: 676, match: 'start' }],
    ['15：45以后开始的场次', { from: 945, match: 'start' }],
    ['18点之前有哪些可以看完', { until: 1080, match: 'fit' }],
    ['2027-03-21 10:30–15:45 的场次', { from: 630, until: 945, match: 'overlap' }],
    ['下午 2-5 点，能全程参加哪场', { from: 840, until: 1020, match: 'fit' }],
    ['晚上九点至次日凌晨一点半', { from: 1260, until: 90, match: 'overlap' }],
    ['17:30 至 24:00 开始拍的有哪些', { from: 1050, until: 1440, match: 'start' }],
    ['中午十二点半', { from: 750, match: 'overlap' }],
    ['十点整前开拍', { until: 600, match: 'start' }],
    ['只看明天下午的场次', { from: 720, until: 1080, match: 'overlap' }],
    ['今晚的夜场还有吗', { from: 1080, until: 1440, match: 'overlap' }],
    ['朝九晚五，10:30—12点能参加哪些场次，几点开拍', { from: 630, until: 720, match: 'overlap' }],
    ['下午1:30到，5点前得走', { from: 810, until: 1020, match: 'overlap' }],
    ['我想看晚场，哪个晚上八点开始？', { from: 1200, until: 1201, match: 'start' }],
    ['明天上午开场的有哪些', { from: 360, until: 720, match: 'start' }],
  ])('interprets %s', (query, window) => expect(parseSessionWindow(query)).toEqual(window));

  it.each([
    '一月一号到三号有拍卖吗',
    '2026-12-27 到 2027-01-04',
    '周三有哪几场？',
    '这两场能不能便宜一点儿？',
    '图录号 506 在第几场？',
    '推荐晚一点的书画场次',
    '从上午9点和下午2点中选一个',
    '第一时间通知我活动安排',
    '25:00',
    '下午两点六十分',
  ])('does not invent a time for %s', (query) => expect(parseSessionWindow(query)).toBeUndefined());
});
