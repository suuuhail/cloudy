/**
 * LinkedIn manifest (connectors.md §2): data only, taken from packages/shared/src/platforms/linkedin.ts
 * so the web composer validates with the same numbers.
 */
import { linkedinPlatform } from '@cloudclipp/shared';
import type { Manifest } from '../sdk';

export const manifest: Manifest = linkedinPlatform;
