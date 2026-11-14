import { defineConfig } from 'vitest/config';

/**
 * MariaDB suite (`npm run test:mariadb`): everything that already runs on MariaDB while the port
 * from Postgres is under way (ADR 0003). It needs the local MariaDB: `npm run db:start`.
 *
 * - test/mariadb/**: the database foundation itself (pool, driver contract, named locks, deadlock
 *   retry, the workspace-filter check, the doctor's database checks, the schema rules, the
 *   migration runner when the process dies mid-statement, the test database helper's cleanup).
 * - the files of the main suite that are converted and import no unconverted code. Add a file
 *   here when its area is converted; the main suite (`npm test`) picks them all up again once
 *   everything is.
 *
 * When the port is finished the tests in test/mariadb move into the main suite's folders and
 * this file goes away. Three tests wait 22 to 25 s each for the server's 20 s idle limit.
 */
export default defineConfig({
  test: {
    name: 'mariadb',
    root: import.meta.dirname,
    include: [
      'test/mariadb/**/*.test.ts',
      'test/unit/config.test.ts',
      'test/unit/migrations.test.ts',
      'test/integration/migrate.test.ts',
      'test/integration/schema.test.ts',
      'test/integration/review-rls.test.ts',
      'test/integration/review-roles.test.ts',
    ],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
