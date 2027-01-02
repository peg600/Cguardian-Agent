import { z } from 'zod';
import { auctionIdSchema, lotIdSchema } from '@auction/contracts';
import { preferencesSchema } from './preferences.js';

export const recentTurns = 4;
export const catalogueLifetime = 30 * 60_000;

const selection = z.strictObject({
  kind: z.enum(['events', 'sessions', 'lots']),
  expiresAt: z.int().positive(),
  eventTitle: z.string().max(100).optional(),
  items: z
    .array(
      z.strictObject({
        eventId: auctionIdSchema,
        sessionId: auctionIdSchema.optional(),
        lotId: lotIdSchema.optional(),
        itemCode: z.int().positive().optional(),
        artistName: z.string().trim().min(1).max(100).optional(),
        city: z.string().trim().min(1).max(100).optional(),
        startsAt: z.iso.datetime({ offset: true }).optional(),
        endsAt: z.iso.datetime({ offset: true }).optional(),
        title: z.string().min(1).max(100),
      }),
    )
    .min(1)
    .max(25),
});

export const memorySchema = z.strictObject({
  preferences: preferencesSchema,
  lastResult: selection.optional(),
});
export type ConversationMemory = z.infer<typeof memorySchema>;
export type LastResult = z.infer<typeof selection>;

// Per-question snapshot only. Never inherit it via a prior turn's memory.
export const consultationSessionSchema = z.strictObject({
  sessionId: auctionIdSchema,
  eventId: auctionIdSchema,
  title: z.string().trim().min(1).max(300),
  eventTitle: z.string().trim().min(1).max(300),
});
export type ConsultationSession = z.infer<typeof consultationSessionSchema>;

export function canRecall(result: LastResult, now: Date) {
  return (
    result.expiresAt > +now &&
    !(result.kind === 'lots' && process.env.KNOWLEDGE_RELEASES === 'database')
  );
}

const turns = z.array(
  z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(4000),
  }),
);

export const maxSnapshotChars = 20_000;
const boundedHistory = (limit: number) =>
  turns
    .max(limit)
    .refine((items) => items.reduce((n, t) => n + t.content.length, 0) <= maxSnapshotChars);

// Legacy jobs and in-flight retries may still contain the original message array.
export const historySnapshotSchema = z.union([
  boundedHistory(20).transform((history) => ({ history })),
  z
    .strictObject({
      version: z.literal(2),
      history: boundedHistory(2 * recentTurns),
      memory: memorySchema,
      consultationSession: consultationSessionSchema.optional(),
      compactedLists: z
        .int()
        .nonnegative()
        .max(2 * recentTurns),
    })
    .transform(({ history, memory, compactedLists, consultationSession }) => ({
      history,
      memory,
      compactedLists,
      ...(consultationSession && { consultationSession }),
    })),
]);
