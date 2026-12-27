import { z } from 'zod';
import { policyAudienceSchema } from '@auction/contracts';

const phrase = z.string().trim().min(1).max(120);
const requirement = z.string().trim().min(1).max(300);
const constraints = z.strictObject({
  city: phrase.optional(),
  titleContains: phrase.optional(),
  artistName: phrase.optional(),
  itemCode: z.int().positive().optional(),
  role: policyAudienceSchema.shape.role,
  channel: policyAudienceSchema.shape.channel,
  activeOnly: z.boolean().optional(),
  currentEvent: z.boolean().optional(),
});

export const researchGoal = z.strictObject({
  tool: z.enum(['events', 'sessions', 'lots', 'guides', 'clarify']),
  objective: z.string().trim().min(1).max(650),
  needs: z.array(requirement).min(1).max(10),
  filters: constraints,
  scopeFrom: z.int().min(1).max(5).optional(),
});
export type Goal = z.infer<typeof researchGoal>;

const record = z.strictObject({
  kind: z.enum(['event', 'session', 'lot', 'guide']),
  title: z.string().min(1).max(300),
  fields: z.record(z.string(), z.string().max(2400)),
  sourceId: z.string().optional(),
  timing: z
    .strictObject({
      start: z.iso.datetime({ offset: true }),
      end: z.iso.datetime({ offset: true }),
    })
    .optional(),
});
export type Fact = z.infer<typeof record>;
export const observations = z.strictObject({
  objective: researchGoal.shape.objective,
  needs: researchGoal.shape.needs,
  facts: z.array(record).max(10),
  gaps: z.array(requirement).max(10),
  stop: z.enum(['sufficient', 'partial', 'unavailable', 'budget', 'clarify']),
  rounds: z.int().min(0).max(2),
});
export type Observations = z.infer<typeof observations>;
