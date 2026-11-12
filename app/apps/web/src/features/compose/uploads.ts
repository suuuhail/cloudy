import { ACCEPTED_IMAGE_MIME, ACCEPTED_VIDEO_MIME, MEDIA_UPLOAD_LIMITS, type MediaAssetResponse } from '@cloudclipp/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { problemText, useToast } from '../../components/ui';
import { uploadMedia } from '../../lib/api';
import { qk } from '../../lib/queries';

export interface UploadItem {
  key: string;
  name: string;
  kind: 'image' | 'video';
  progress: number;
  previewUrl: string | null;
  error?: string;
}

const IMAGE_EXT = /\.(jpe?g|png|webp|heic|heif)$/i;
const VIDEO_EXT = /\.(mp4|mov|webm)$/i;

/** Kind of a file from its MIME type or extension (HEIC often has no MIME type on Windows). */
export function fileKind(file: { name: string; type: string }): 'image' | 'video' | null {
  if ((ACCEPTED_IMAGE_MIME as readonly string[]).includes(file.type) || (!file.type && IMAGE_EXT.test(file.name))) return 'image';
  if ((ACCEPTED_VIDEO_MIME as readonly string[]).includes(file.type) || (!file.type && VIDEO_EXT.test(file.name))) return 'video';
  if (IMAGE_EXT.test(file.name)) return 'image';
  if (VIDEO_EXT.test(file.name)) return 'video';
  return null;
}

/** Reason a file cannot be uploaded, or null (first-run.md §8 caps). */
export function rejectReason(file: { name: string; type: string; size: number }): string | null {
  const kind = fileKind(file);
  if (!kind) return 'Use JPEG, PNG, WebP or HEIC images, or MP4, MOV or WebM videos.';
  const max = kind === 'image' ? MEDIA_UPLOAD_LIMITS.imageMaxBytes : MEDIA_UPLOAD_LIMITS.videoMaxBytes;
  if (file.size > max) return `${kind === 'image' ? 'Images' : 'Videos'} can be at most ${Math.round(max / (1024 * 1024)).toLocaleString('en-US')} MB.`;
  return null;
}

/** Uploads with progress (POST /api/media). Finished assets go into the media query cache. */
export function useMediaUploads(onUploaded: (res: MediaAssetResponse) => void) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const controllers = useRef(new Map<string, AbortController>());
  const qc = useQueryClient();
  const toast = useToast();
  const cb = useRef(onUploaded);
  cb.current = onUploaded;

  useEffect(
    () => () => {
      controllers.current.forEach((c) => c.abort());
    },
    [],
  );

  const patch = (key: string, p: Partial<UploadItem>) => setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x)));
  const drop = useCallback((key: string) => {
    setItems((xs) => {
      const hit = xs.find((x) => x.key === key);
      if (hit?.previewUrl) URL.revokeObjectURL(hit.previewUrl);
      return xs.filter((x) => x.key !== key);
    });
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
  }, []);

  const start = useCallback(
    (files: readonly File[]) => {
      for (const file of files) {
        const reason = rejectReason(file);
        if (reason) {
          toast.error(`Can't upload ${file.name}`, reason);
          continue;
        }
        const kind = fileKind(file) ?? 'image';
        const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`;
        const controller = new AbortController();
        controllers.current.set(key, controller);
        let previewUrl: string | null = null;
        try {
          previewUrl = URL.createObjectURL(file);
        } catch {
          previewUrl = null;
        }
        setItems((xs) => [...xs, { key, name: file.name, kind, progress: 0, previewUrl }]);
        uploadMedia(file, { signal: controller.signal, onProgress: (f) => patch(key, { progress: f }) })
          .then((res) => {
            controllers.current.delete(key);
            qc.setQueryData(qk.media(res.asset.id), res);
            cb.current(res);
            drop(key);
          })
          .catch((err: unknown) => {
            controllers.current.delete(key);
            if (err instanceof DOMException && err.name === 'AbortError') return;
            const { title, detail } = problemText(err, 'Upload failed');
            patch(key, { error: detail ? `${title}: ${detail}` : title });
          });
      }
    },
    [qc, toast, drop],
  );

  const busy = items.filter((x) => !x.error).length;
  return { items, start, cancel: drop, busy };
}
