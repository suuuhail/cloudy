/**
 * connectors.md §4 / engine.md §9: no substring matching on response bodies or messages outside a
 * connector's errors.ts (the "lint rule (or test)"). Also: no `if (platform === …)` outside connectors/.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..', 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('connector code rules', () => {
  it('matches error text only inside errors.ts / error-table.ts', () => {
    const offenders: string[] = [];
    for (const file of walk(join(SRC, 'connectors'))) {
      if (/[\\/](errors|error-table)\.ts$/.test(file)) continue;
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (/\b(text|body|message|json|error|err|detail|statusText)\??\.(includes|indexOf|startsWith|endsWith|match)\(/.test(line)) {
          offenders.push(`${relative(SRC, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('keeps platform branches inside connectors/', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (file.includes(`${join(SRC, 'connectors')}`)) continue;
      const text = readFileSync(file, 'utf8');
      if (/(connector_?[iI]d|platform)\s*===?\s*['"](instagram|youtube|linkedin|sandbox)['"]/.test(text)) offenders.push(relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });
});
