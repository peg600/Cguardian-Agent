import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    alias: {
      '#imports': fileURLToPath(new URL('./tests/fixtures/runtime.ts', import.meta.url)),
      '~/utils/fetchUtils': fileURLToPath(
        new URL('./tests/fixtures/fetchUtils.ts', import.meta.url),
      ),
    },
    environment: 'node',
    include: [
      'apps/*/src/**/*.test.ts',
      'apps/web/tests/**/*.test.ts',
      'apps/api/evals/**/*.test.ts',
      'packages/*/src/**/*.test.ts',
    ],
    clearMocks: true,
  },
});
