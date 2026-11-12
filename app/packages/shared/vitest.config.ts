import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'shared',
    root: import.meta.dirname,
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    environment: 'node',
  },
});
