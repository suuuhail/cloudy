/**
 * What a guest starts with (ADR 0023 §3, §7): three channels on the Sandbox, the pretend platform.
 * They are made in the transaction that makes the guest's workspace (./workspace.ts), so a guest has
 * all three or no workspace at all, and never six.
 *
 * Their behaviour is scripted, not left to chance: "Demo: unreliable" loses the reply to the first
 * request of every post, so every visitor sees Cloudy check instead of posting twice.
 */
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { sandboxPlatform, type SandboxChannelSettings } from '@cloudclipp/shared';
import { manifest } from '../connectors/sandbox/manifest';
import { toJson, type Trx } from '../db/index';

interface GuestChannel {
  key: string;
  displayName: string;
  settings: SandboxChannelSettings;
}

/** In the order the composer lists them. */
export const GUEST_CHANNELS: readonly GuestChannel[] = [
  { key: 'reliable', displayName: 'Demo: reliable', settings: { profile: 'reliable', idempotency: 'native_key', scripted: true } },
  { key: 'unreliable', displayName: 'Demo: unreliable', settings: { profile: 'flaky', idempotency: 'record_key', scripted: true } },
  { key: 'rate_limited', displayName: 'Demo: rate limited', settings: { profile: 'rate_limited', idempotency: 'native_key', scripted: true } },
];

export async function createGuestChannels(trx: Trx, workspaceId: string): Promise<void> {
  await trx
    .insertInto('channel')
    .values(
      GUEST_CHANNELS.map((ch, i) => {
        // The same for one workspace every time: the unique key on a workspace's accounts then
        // refuses a second set, whatever happens above.
        const account = createHash('sha256').update(`${workspaceId}/${ch.key}`).digest('hex').slice(0, 10);
        return {
          workspace_id: workspaceId,
          connector_id: sandboxPlatform.id,
          connector_version: manifest.version,
          external_id: `sbx-${account}`,
          display_name: ch.displayName,
          handle: `@demo_${ch.key}`,
          capabilities: toJson({ ...manifest.capabilities }),
          settings: toJson({ ...ch.settings }),
          // Channels are listed by age: a millisecond apart keeps this order.
          created_at: sql<Date>`now(3) + interval ${i * 1000} microsecond`,
        };
      }),
    )
    .execute();
}
