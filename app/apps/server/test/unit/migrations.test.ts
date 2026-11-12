import { describe, expect, it } from 'vitest';
import { listMigrationFiles } from '../../src/db/migrate';

/** Reserved ranges (db/migrations/README.md). */
const RANGES = [
  { owner: 'foundation', min: 1, max: 99 },
  { owner: 'engine', min: 100, max: 199 },
  { owner: 'connectors', min: 200, max: 299 },
  { owner: 'media', min: 300, max: 399 },
  { owner: 'labels', min: 400, max: 499 },
];

describe('migration files', () => {
  it('are uniquely numbered, ordered, and inside a reserved range', () => {
    const files = listMigrationFiles();
    expect(files.slice(0, 3).map((f) => f.file)).toEqual(['0001_roles_grants_extensions.sql', '0002_better_auth.sql', '0003_core_schema.sql']);
    const versions = files.map((f) => Number(f.version));
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    for (const v of versions) expect(RANGES.some((r) => v >= r.min && v <= r.max), String(v)).toBe(true);
    for (const f of files) expect(f.checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});
