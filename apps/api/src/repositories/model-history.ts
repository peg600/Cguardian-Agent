import type { PoolClient } from 'pg';
import { compactCatalogue } from '../agent/catalogue-memory.js';
import {
  canRecall,
  memorySchema,
  maxSnapshotChars,
  recentTurns,
  type ConversationMemory,
} from '../agent/conversation-memory.js';
import { updatePreferences } from '../agent/preferences.js';
import { redactContacts } from '../tools/contact-text.js';

type Previous = {
  role: 'user' | 'assistant';
  content: string;
  created_at: Date;
  memory: unknown;
  catalogue: unknown[] | null;
};

// Called under the conversation lock. Carry explicit preferences forward from the
// preceding user turn instead of scanning or summarizing the entire conversation.
export async function readModelHistory(
  client: PoolClient,
  conversationId: string,
  beforeSequence: number,
  question: string,
  now: Date,
) {
  const recent = await client.query<Previous>(
    `WITH recent AS (
       SELECT m.role, m.sequence,m.run_id,m.created_at,
              CASE WHEN m.role='user' THEN r.input ELSE m.content END AS content,
              CASE WHEN m.role='user' THEN r.history->'memory' END AS memory
         FROM app.messages m
         LEFT JOIN app.workflow_runs r ON r.user_message_id=m.id AND r.conversation_id=m.conversation_id
        WHERE m.conversation_id=$1 AND m.sequence<$2
          AND ((m.role='user' AND r.id IS NOT NULL) OR (m.role='assistant' AND m.output_key='final'))
          AND NOT EXISTS (
            SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=COALESCE(r.id,m.run_id)
              AND t.plan->>'type'='consultation')
          ${
            process.env.KNOWLEDGE_RELEASES === 'database'
              ? `AND (m.role='user' OR (m.sources='[]'::jsonb AND NOT EXISTS (
             SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=m.run_id AND t.result->'data' ? 'lots'
            )))`
              : ''
          }
        ORDER BY m.sequence DESC LIMIT $3
     )
     SELECT recent.*, CASE WHEN role='assistant' THEN (
       SELECT jsonb_agg(t.result ORDER BY t.display_order)
       FROM app.workflow_tasks t WHERE t.run_id=recent.run_id AND t.published
         AND t.plan->>'type'='auction' AND t.plan->>'visibility' IS DISTINCT FROM 'internal'
     ) END AS catalogue FROM recent ORDER BY sequence`,
    [conversationId, beforeSequence, 2 * recentTurns],
  );
  let memory: ConversationMemory = { preferences: {} };
  let compactedLists = 0;
  const history = recent.rows.map((row) => {
    let content = redactContacts(row.content);
    if (row.role === 'user') {
      const saved = memorySchema.safeParse(row.memory);
      if (saved.success) memory = saved.data;
      else memory.preferences = updatePreferences(memory.preferences, content);
    } else if (row.catalogue?.length) {
      const summary = compactCatalogue(row.content, row.catalogue, row.created_at, now);
      memory.lastResult = summary.lastResult;
      if (summary.content !== row.content) {
        compactedLists++;
        content = redactContacts(summary.content);
      }
    }
    return { role: row.role, content: content.slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, '') };
  });
  if (memory.lastResult && !canRecall(memory.lastResult, now)) delete memory.lastResult;
  memory.preferences = updatePreferences(memory.preferences, redactContacts(question));
  let remaining = maxSnapshotChars;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    if (message.content.length > remaining) {
      history.splice(0, i + 1);
      break;
    }
    remaining -= message.content.length;
  }
  return { version: 2, history, memory, compactedLists };
}
