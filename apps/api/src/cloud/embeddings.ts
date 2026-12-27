import OpenAI from 'openai';
import type { Pool } from 'pg';
import { z } from 'zod';
import { lotVectorSchema } from '@auction/contracts';
import { AgentError, bounded, checkAbort } from '../agent/errors.js';
import { reserveInference } from './budget.js';

import { embeddingModel } from './models.js';
export { embeddingModel };
export const dimensions = 1024;
const vector = lotVectorSchema.refine((row) => row.length === dimensions);
const response = z.object({
  data: z.array(z.object({ index: z.int().nonnegative(), embedding: vector })),
});

export type Embed = (inputs: string[], signal: AbortSignal) => Promise<number[][]>;

export function createEmbedder(env: NodeJS.ProcessEnv = process.env, setupPool?: Pool): Embed {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new AgentError('MODEL_NOT_CONFIGURED', '缺少向量服务配置。');
  const client = new OpenAI({
    apiKey,
    baseURL: 'https://api.openai.com/v1',
    adminAPIKey: null,
    organization: null,
    project: null,
    maxRetries: 0,
    logLevel: 'off',
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      }),
  });
  return async (inputs, signal) => {
    if (!inputs.length) return [];
    checkAbort(signal);
    const settle = await reserveInference(
      env,
      {
        model: embeddingModel,
        operation: setupPool ? 'index' : 'retrieval',
        body: inputs,
        maxOutput: 0,
        signal,
      },
      setupPool,
    );
    try {
      const result = await bounded(signal, setupPool ? 30000 : 6000, (active) =>
        client.embeddings.create(
          {
            model: embeddingModel,
            dimensions,
            encoding_format: 'float',
            input: inputs,
          },
          { signal: active },
        ),
      );
      if (result.usage)
        await settle?.({
          input_tokens: result.usage.prompt_tokens,
          output_tokens: 0,
          total_tokens: result.usage.total_tokens,
        });
      const rows = response.parse(result).data.sort((a, b) => a.index - b.index);
      if (rows.length !== inputs.length || rows.some((row, i) => row.index !== i))
        throw Error('Incomplete embedding batch');
      return rows.map((row) => row.embedding);
    } catch {
      checkAbort(signal);
      throw new AgentError('RETRIEVAL_UNAVAILABLE', '暂时无法生成检索向量。');
    }
  };
}
