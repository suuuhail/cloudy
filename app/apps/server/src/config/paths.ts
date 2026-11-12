import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of the repository root (the folder holding the root package.json and `.env`). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** Resolves a configured path: absolute paths stay, relative ones are taken from the repository root. */
export function resolveFromRoot(p: string): string {
  return isAbsolute(p) ? p : resolve(REPO_ROOT, p);
}

/** Built web app served by `npm start` (`--serve-web`). */
export const WEB_DIST_DIR = resolve(REPO_ROOT, 'apps/web/dist');

/** SQL migrations folder. */
export const MIGRATIONS_DIR = resolve(REPO_ROOT, 'apps/server/src/db/migrations');
