/**
 * Youtube manifest (connectors.md §2): data only, taken from packages/shared/src/platforms/youtube.ts so
 * the web composer validates with the same numbers. OWNER: connectors builder.
 */
import { youtubePlatform } from '@cloudclipp/shared';
import type { Manifest } from '../sdk';

export const manifest: Manifest = youtubePlatform;
