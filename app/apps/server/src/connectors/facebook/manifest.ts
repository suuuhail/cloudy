/**
 * Facebook manifest (connectors.md §2): data only, taken from packages/shared/src/platforms/facebook.ts so
 * the web composer validates with the same numbers.
 */
import { facebookPlatform } from '@cloudclipp/shared';
import type { Manifest } from '../sdk';

export const manifest: Manifest = facebookPlatform;
