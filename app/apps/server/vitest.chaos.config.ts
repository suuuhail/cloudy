import { defineConfig } from 'vitest/config';

/**
 * `npm run test:chaos` (first-run.md §13.5): CHAOS_N deliveries (default 1000) on the Sandbox
 * platform with kill points and fault injection. Owned by the engine builder.
 */
export default defineConfig({
  test: {
    name: 'chaos',
    root: import.meta.dirname,
    include: ['test/chaos/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30 * 60_000,
    hookTimeout: 5 * 60_000,
    passWithNoTests: true,
    fileParallelism: false,
  },
});
