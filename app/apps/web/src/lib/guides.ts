/**
 * The setup guides from docs/guides, bundled as text and rendered in-app (ui.md §3.6 help drawer),
 * so the drawer always matches the docs.
 */
import connectFacebook from '../../../../docs/guides/connect-facebook.md?raw';
import connectInstagram from '../../../../docs/guides/connect-instagram.md?raw';
import connectLinkedin from '../../../../docs/guides/connect-linkedin.md?raw';
import connectYoutube from '../../../../docs/guides/connect-youtube.md?raw';
import publicMediaTunnel from '../../../../docs/guides/public-media-tunnel.md?raw';
import type { GuideId } from './connector-ui';

export const GUIDES: Readonly<Record<GuideId, { title: string; source: string; file: string }>> = {
  'connect-instagram': { title: 'Connect Instagram', source: connectInstagram, file: 'connect-instagram.md' },
  'connect-facebook': { title: 'Connect a Facebook Page', source: connectFacebook, file: 'connect-facebook.md' },
  'connect-youtube': { title: 'Connect YouTube', source: connectYoutube, file: 'connect-youtube.md' },
  'connect-linkedin': { title: 'Connect LinkedIn', source: connectLinkedin, file: 'connect-linkedin.md' },
  'public-media-tunnel': { title: 'Media tunnel for Instagram', source: publicMediaTunnel, file: 'public-media-tunnel.md' },
};

/** Maps a relative guide link (e.g. "public-media-tunnel.md") to a guide id. */
export function guideFromHref(href: string): GuideId | null {
  const file = href.split('#')[0]?.split('/').pop() ?? '';
  const hit = (Object.keys(GUIDES) as GuideId[]).find((id) => GUIDES[id].file === file);
  return hit ?? null;
}

/** Drops the first "# Title" line (the drawer shows the title itself). */
export function guideBody(id: GuideId): string {
  return GUIDES[id].source.replace(/^\s*#\s+[^\n]*\n/, '');
}
