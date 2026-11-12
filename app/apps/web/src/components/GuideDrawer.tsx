import { BookOpen } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { GuideId } from '../lib/connector-ui';
import { guideBody, guideFromHref, GUIDES } from '../lib/guides';
import { Markdown } from './Markdown';
import { Dialog } from './ui';

/** Help drawer that renders a docs/guides file in-app (ui.md §3.6). Links between guides stay inside. */
export function GuideDrawer({ guide, open, onClose }: { guide: GuideId; open: boolean; onClose: () => void }) {
  const [current, setCurrent] = useState<GuideId>(guide);
  useEffect(() => {
    if (open) setCurrent(guide);
  }, [guide, open]);
  const meta = GUIDES[current];
  return (
    <Dialog
      open={open}
      onClose={onClose}
      variant="drawer"
      title={
        <span className="flex items-center gap-2">
          <BookOpen size={18} strokeWidth={1.75} className="text-tone-violet" aria-hidden="true" />
          {meta.title}
        </span>
      }
      description={<span className="font-mono text-xs">docs/guides/{meta.file}</span>}
    >
      <Markdown
        source={guideBody(current)}
        onRelativeLink={(href) => {
          const id = guideFromHref(href);
          if (id) setCurrent(id);
          return id !== null;
        }}
      />
    </Dialog>
  );
}
