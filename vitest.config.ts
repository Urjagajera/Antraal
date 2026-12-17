import { defineConfig } from 'vitest/config';

// One test run for the whole repo: finds *.test.ts in every package.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts'],
    environment: 'node',
  },
});
