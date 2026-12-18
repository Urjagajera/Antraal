import { defineConfig } from 'vitest/config';

// One test run for the whole repo: finds *.test.ts in every package.
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'demo/test/**/*.test.ts', 'infra/test/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    // The CDK template tests bundle Lambdas with esbuild, which takes 5-10 s on slower PCs.
    testTimeout: 60_000,
  },
});
