import { defineConfig } from 'vitest/config';

// One test run for the whole repo: finds *.test.ts in every package.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'demo/test/**/*.test.ts', 'infra/test/**/*.test.ts'],
    environment: 'node',
  },
});
