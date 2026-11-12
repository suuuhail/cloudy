import { defineConfig } from 'vitest/config';

/**
 * `npm test` runs every project: packages/shared, apps/server (unit + integration, no chaos) and
 * apps/web. The chaos suite has its own config (`npm run test:chaos`).
 */
export default defineConfig({
  test: {
    projects: ['packages/shared/vitest.config.ts', 'apps/server/vitest.config.ts', 'apps/web/vitest.config.ts'],
    passWithNoTests: true,
  },
});
