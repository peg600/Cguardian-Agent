import type { PoolClient } from 'pg';
import { compactCatalogue } from '../agent/catalogue-memory.js';
import {
  canRecall,
  consultationSessionSchema,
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

// A form interruption isn't a normal chat turn. Resolve only its catalogue
// selection, even when this is the conversation's very first read-only question.
async function selectedSession(client: PoolClient, conversationId: string) {
  const result = await client.query(
    `SELECT a.id AS "sessionId", a.event_id AS "eventId", a.title, e.title AS "eventTitle"
       FROM app.form_drafts d
       JOIN app.workflow_runs r ON r.id=d.run_id AND r.conversation_id=d.conversation_id
       JOIN app.auctions a ON a.id=d.fields->>'auctionSessionId'
       JOIN app.auction_events e ON e.id=a.event_id AND e.is_demo=a.is_demo
      WHERE d.conversation_id=$1 AND d.status IN ('collecting','ready')
        AND r.status='waiting_input' AND r.interrupt_id IS NOT NULL`,
    [conversationId],
  );
  if (result.rows.length !== 1) return;
  const session = consultationSessionSchema.safeParse(result.rows[0]);
  return session.success ? session.data : undefined;
}

// Called under the conversation lock. Carry explicit preferences forward from the
// preceding user turn instead of scanning or summarizing the entire conversation.
export async function readModelHistory(
  client: PoolClient,
  conversationId: string,
  beforeSequence: number,
  question: string,
  now: Date,
  includeConsultation = false,
) {
  const consultationSession = includeConsultation
    ? await selectedSession(client, conversationId)
    : undefined;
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
  return {
    version: 2,
    history,
    memory,
    compactedLists,
    ...(consultationSession && { consultationSession }),
  };
}
