/**
 * Sandbox manifest (connectors.md §2): data only, taken from packages/shared/src/platforms/sandbox.ts so
 * the web composer validates with the same numbers. OWNER: connectors builder.
 */
import { sandboxPlatform } from '@cloudclipp/shared';
import type { Manifest } from '../sdk';

export const manifest: Manifest = sandboxPlatform;
