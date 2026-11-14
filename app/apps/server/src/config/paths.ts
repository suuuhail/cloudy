import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Set by the deploy build (the repository's build.mjs): the code then runs as one bundled file in
 * `dist/`, with the web app in `dist/web` and the migrations in `dist/migrations` beside it.
 */
declare const __CLOUDY_BUNDLE__: boolean | undefined;
export const BUNDLED = typeof __CLOUDY_BUNDLE__ !== 'undefined' && __CLOUDY_BUNDLE__ === true;

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path of the repository root (the folder holding the root package.json and `.env`).
 * In the deploy build: the folder that holds `dist/`.
 */
export const REPO_ROOT = BUNDLED ? resolve(HERE, '..') : resolve(HERE, '../../../..');

/** Resolves a configured path: absolute paths stay, relative ones are taken from the repository root. */
export function resolveFromRoot(p: string): string {
  return isAbsolute(p) ? p : resolve(REPO_ROOT, p);
}

/** Built web app served by `npm start` (`--serve-web`). */
export const WEB_DIST_DIR = BUNDLED ? resolve(HERE, 'web') : resolve(REPO_ROOT, 'apps/web/dist');

/** SQL migrations folder (MariaDB; the only schema). */
export const MIGRATIONS_DIR = BUNDLED ? resolve(HERE, 'migrations') : resolve(REPO_ROOT, 'apps/server/src/db/migrations-mariadb');
