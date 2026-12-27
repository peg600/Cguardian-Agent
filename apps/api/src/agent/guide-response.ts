import type { AnswerSource, PolicyAudience } from '@auction/contracts';

// A bounded second read from the approved general guides. Scope and expiry
// are applied by the index, not inferred from the text of a selected passage.
export type GuideIndex = (signal: AbortSignal, audience: PolicyAudience) => Promise<AnswerSource[]>;
