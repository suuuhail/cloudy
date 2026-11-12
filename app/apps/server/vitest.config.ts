import { defineProject } from 'vitest/config';

/**
 * Server tests: unit, integration, engine, connector routes, media and the connector contract tests
 * next to the code (src/**). Integration-style suites create a temporary database per test file on
 * the dev Postgres (see test/helpers/db.ts); start it first with `npm run db:start`. Media tests
 * also need ffmpeg/ffprobe. The chaos suite has its own config (vitest.chaos.config.ts).
 *
 * Run one area: `npx vitest run --project server apps/server/test/engine`.
 */
export default defineProject({
  test: {
    name: 'server',
    root: import.meta.dirname,
    include: [
      'test/unit/**/*.test.ts',
      'test/integration/**/*.test.ts',
      'test/engine/**/*.test.ts',
      'test/connectors/**/*.test.ts',
      'test/media/**/*.test.ts',
      'src/**/*.test.ts',
    ],
    exclude: ['test/chaos/**', '**/node_modules/**'],
    environment: 'node',
    // Engine and media suites run real loops, ffmpeg and temp databases.
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
