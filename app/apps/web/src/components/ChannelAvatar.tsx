import type { ChannelHealth, ConnectorId } from '@cloudclipp/shared';
import { Avatar, ProgressRing } from './ui';
import { HEALTH_LOOK, toneColor } from '../lib/states';
import { PlatformIcon } from './PlatformIcon';

export interface ChannelLike {
  connectorId: ConnectorId;
  displayName: string;
  handle: string | null;
  avatarUrl: string | null;
}

export function channelLabel(c: ChannelLike): string {
  return c.handle ? `@${c.handle.replace(/^@/, '')}` : c.displayName;
}

/** Channel avatar with a platform badge, and optionally a health ring. */
export function ChannelAvatar({ channel, size = 36, health, decorative = true }: { channel: ChannelLike; size?: number; health?: ChannelHealth; decorative?: boolean }) {
  const avatar = <Avatar name={channel.displayName} src={channel.avatarUrl} size={size} decorative={decorative} badge={<PlatformIcon id={channel.connectorId} size={Math.max(9, Math.round(size * 0.28))} />} />;
  if (!health) return avatar;
  const look = HEALTH_LOOK[health];
  return (
    <ProgressRing value={look.score} size={size + 12} stroke={3} color={toneColor(look.tone)} label={`${channel.displayName}: ${look.label}`}>
      {avatar}
    </ProgressRing>
  );
}
