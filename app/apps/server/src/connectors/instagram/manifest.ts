/**
 * Instagram manifest (connectors.md §2): data only, taken from packages/shared/src/platforms/instagram.ts so
 * the web composer validates with the same numbers. OWNER: connectors builder.
 */
import { instagramPlatform } from '@cloudclipp/shared';
import type { Manifest } from '../sdk';

export const manifest: Manifest = instagramPlatform;
