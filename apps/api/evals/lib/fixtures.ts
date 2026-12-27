import type { KnowledgeChunk, KnowledgeRetriever } from '../../src/adapters/ragflow.js';
import type { ChunkFixture } from './types.js';

export { fixtureAuctions, createMemoryForms } from '../../src/demo/memory.js';
export function fixtureRetriever(chunks: ChunkFixture[]): KnowledgeRetriever {
  return {
    async retrieve() {
      return chunks.map((chunk): KnowledgeChunk => ({ ...chunk }));
    },
  };
}
