import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUNDLED } from '../config/paths';

/**
 * True when the module with this `import.meta.url` is the process entry point (`tsx file.ts`).
 *
 * In the deploy build every module of a bundle shares the bundle's URL, so the URL says nothing:
 * there, a module is the entry point only when the bundle file is named after it
 * (`bundleName` 'migrate' for dist/migrate.js). A module without a bundle name never is.
 */
export function isMainModule(moduleUrl: string, bundleName?: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  if (BUNDLED) return bundleName !== undefined && basename(entry) === `${bundleName}.js`;
  try {
    return pathToFileURL(realpathSync(entry)).href === moduleUrl;
  } catch {
    return pathToFileURL(entry).href === moduleUrl;
  }
}
