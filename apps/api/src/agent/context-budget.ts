import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { recordOperation } from '../adapters/tracing.js';
import { isPreferenceExchange } from './preferences.js';
import { redactContacts } from '../tools/contact-text.js';
import { canRecall, recentTurns, type ConversationMemory } from './conversation-memory.js';
import type { RunInput } from './ports.js';

export const contextLimits = { history: 2000, memory: 500, total: 3000 } as const;
export const consultationInstructions =
  'consultationSession 是访客在当前预约草稿中选定的专场及所属拍卖会。遇到“这个拍场”“我选的专场”等指代时用它定位，无需再问名称；当前问题明确指定其他对象时以本轮为准。通用问题不限定专场。专场信息只用于消解指代，条款和日程须重新查询，不得据此操作预约。';
type Turn = RunInput['history'][number];
let encoder: Tiktoken | undefined;

// JS BPE slows down on long runs without word boundaries. Bound each piece,
// reserve one token per split and reuse counts only inside the current request.
function counter() {
  const cache = new Map<string, number>();
  return (value: unknown) => {
    encoder ??= new Tiktoken(ranks);
    const pieces = JSON.stringify(value).match(/[\s\S]{1,48}/gu)!;
    let total = pieces.length - 1;
    for (const piece of pieces) {
      let length = cache.get(piece);
      if (length === undefined) {
        length = encoder.encode(piece, [], []).length;
        cache.set(piece, length);
      }
      total += length;
    }
    return total;
  };
}

function memoryForPlanner(
  memory: ConversationMemory | undefined,
  now: Date,
  tokenCount: ReturnType<typeof counter>,
) {
  if (!memory) return;
  const preferences = memory.preferences;
  const last = memory.lastResult;
  if (last && canRecall(last, now)) {
    // Database identifiers stay in trusted lookup code. Never send a partial
    // numbered list: it could change the meaning of "the second session".
    const items = last.items.map(({ title, itemCode, artistName, city, startsAt, endsAt }) => ({
      title: redactContacts(title),
      ...(itemCode && { itemCode }),
      ...(artistName && { artistName: redactContacts(artistName) }),
      ...(city && { city: redactContacts(city) }),
      ...(startsAt &&
        endsAt && {
          time: [startsAt, endsAt].map((t) =>
            new Date(Date.parse(t) + 28800000).toISOString().slice(0, 16),
          ),
        }),
    }));
    const value = {
      preferences,
      lastResult: {
        kind: last.kind,
        ...(last.eventTitle && { eventTitle: redactContacts(last.eventTitle) }),
        items,
      },
    };
    if (tokenCount(value) <= contextLimits.memory) return value;
  }
  if (Object.keys(preferences).length && tokenCount({ preferences }) <= contextLimits.memory)
    return { preferences };
}

function recentPairs(history: Turn[]) {
  const groups: Turn[][] = [];
  let preferenceTurn = false;
  for (const { role, content } of history.slice(-2 * recentTurns)) {
    const turn = { role, content: redactContacts(content).slice(0, 4000) };
    if (role === 'user') preferenceTurn = isPreferenceExchange(turn.content);
    if (preferenceTurn) continue;
    if (role === 'user') groups.push([turn]);
    else if (groups.length) groups.at(-1)!.push(turn);
  }
  return groups.slice(-recentTurns);
}

function fitLatest(group: Turn[], fits: (turns: Turn[]) => boolean) {
  // If even the latest exchange exceeds its budget, keep its question first.
  const kept: Turn[] = [];
  for (const turn of group) {
    if (fits([...kept, turn])) {
      kept.push(turn);
      continue;
    }
    const chars = Array.from(turn.content);
    let low = 0,
      high = chars.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (fits([...kept, { ...turn, content: chars.slice(0, mid).join('') + '…' }])) low = mid;
      else high = mid;
    }
    if (low) kept.push({ ...turn, content: chars.slice(0, low).join('') + '…' });
    break;
  }
  return kept;
}

export function buildPlannerContext(
  input: Pick<RunInput, 'history' | 'memory' | 'compactedLists' | 'consultationSession'>,
  now: Date,
) {
  const tokenCount = counter();
  const memory = memoryForPlanner(input.memory, now, tokenCount);
  const groups = recentPairs(input.history);
  const selected = input.consultationSession;
  const consultationSession = selected && {
    title: redactContacts(selected.title),
    eventTitle: redactContacts(selected.eventTitle),
  };
  const wrap = (history: Turn[]) => ({
    history,
    ...(memory && { memory }),
    ...(consultationSession && { consultationSession }),
  });
  const fits = (history: Turn[]) =>
    tokenCount(history) <= contextLimits.history &&
    tokenCount(wrap(history)) <= contextLimits.total;
  let history: Turn[] = [];
  let clipped = false;
  for (const group of groups.reverse()) {
    const candidate = [...group, ...history];
    if (fits(candidate)) history = candidate;
    else {
      if (!history.length) {
        history = fitLatest(group, fits);
        clipped = true;
      }
      break;
    }
  }
  const fields = wrap(history);
  const metrics = {
    historyTokens: tokenCount(history),
    memoryTokens: memory ? tokenCount(memory) : 0,
    contextTokens: tokenCount(fields),
    keptMessages: history.length,
    droppedMessages: input.history.length - history.length,
    clipped,
    compactedLists: input.compactedLists ?? 0,
    preferenceCount: Object.keys(memory?.preferences ?? {}).length,
    catalogueItems: memory && 'lastResult' in memory ? memory.lastResult.items.length : 0,
  };
  return { fields, metrics };
}

export async function plannerContext(input: RunInput, now: Date) {
  const start = Date.now();
  const { fields, metrics } = buildPlannerContext(input, now);
  await recordOperation('chain', 'planner.context', start, { metadata: metrics });
  if (process.env.AUCTION_PROFILE === 'vercel')
    console.info(JSON.stringify({ event: 'planner.context', ...metrics }));
  return fields;
}
