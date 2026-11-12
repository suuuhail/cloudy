/**
 * Local media storage under `DATA_DIR/media` (first-run.md §10):
 *
 *   media/<sha256[0:2]>/<sha256>            originals, content-addressed (shared by identical uploads)
 *   media/renditions/<asset_id>/<profile>.<ext>   fix outputs, one per (asset, profile)
 *   media/tmp/                              uploads and fix outputs in progress (renamed into place)
 *
 * Storage keys are relative, use forward slashes, and are generated here only; `resolveKey()`
 * refuses anything that would leave the media directory.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SHA_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_RE = /^[a-z0-9_]{1,40}$/;
const EXT_RE = /^[a-z0-9]{1,8}$/;

export class MediaStorage {
  readonly root: string;

  constructor(mediaDir: string) {
    this.root = resolve(mediaDir);
  }

  originalKey(sha256: string): string {
    if (!SHA_RE.test(sha256)) throw new Error('invalid sha256');
    return `${sha256.slice(0, 2)}/${sha256}`;
  }

  renditionKey(assetId: string, profile: string, ext: string): string {
    if (!UUID_RE.test(assetId) || !PROFILE_RE.test(profile) || !EXT_RE.test(ext)) throw new Error('invalid rendition key parts');
    return `renditions/${assetId.toLowerCase()}/${profile}.${ext}`;
  }

  renditionDir(assetId: string): string {
    if (!UUID_RE.test(assetId)) throw new Error('invalid asset id');
    return this.resolveKey(`renditions/${assetId.toLowerCase()}`);
  }

  /** Absolute path of a storage key; throws when the key would escape the media directory. */
  resolveKey(key: string): string {
    if (!key || isAbsolute(key) || key.includes('\0') || key.split(/[\\/]/).some((p) => p === '..' || p === '')) {
      throw new Error('invalid storage key');
    }
    const abs = resolve(this.root, key);
    const rel = relative(this.root, abs);
    if (rel.startsWith('..') || isAbsolute(rel) || !abs.startsWith(this.root + sep)) throw new Error('invalid storage key');
    return abs;
  }

  tmpDir(): string {
    return join(this.root, 'tmp');
  }

  /** A fresh path in tmp/ (same volume as the final location, so the rename is atomic). */
  async tmpPath(ext = 'part'): Promise<string> {
    await mkdir(this.tmpDir(), { recursive: true });
    return join(this.tmpDir(), `${randomUUID()}.${ext}`);
  }

  async ensureRoot(): Promise<void> {
    await mkdir(this.tmpDir(), { recursive: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      return (await stat(this.resolveKey(key))).isFile();
    } catch {
      return false;
    }
  }

  async size(key: string): Promise<number> {
    return (await stat(this.resolveKey(key))).size;
  }

  /**
   * Moves a finished temp file to `key`. When the destination already exists (identical content for
   * content-addressed keys) the temp file is discarded unless `replace`.
   */
  async place(tmpFile: string, key: string, opts: { replace?: boolean } = {}): Promise<'moved' | 'existing'> {
    const dest = this.resolveKey(key);
    await mkdir(dirname(dest), { recursive: true });
    if (!opts.replace) {
      try {
        if ((await stat(dest)).isFile()) {
          await rm(tmpFile, { force: true });
          return 'existing';
        }
      } catch {
        // not there yet
      }
    }
    await rename(tmpFile, dest);
    return 'moved';
  }

  /** Deletes a stored file; false when it was missing or could not be removed (logged by the caller). */
  async remove(key: string): Promise<boolean> {
    try {
      await unlink(this.resolveKey(key));
      return true;
    } catch {
      return false;
    }
  }

  async removeDir(abs: string): Promise<void> {
    if (!abs.startsWith(this.root + sep)) throw new Error('refusing to remove outside the media directory');
    await rm(abs, { recursive: true, force: true });
  }

  /** Removes temp files older than `maxAgeMs` (crashed uploads / fixes). */
  async sweepTmp(maxAgeMs: number, now = Date.now()): Promise<number> {
    let removed = 0;
    let names: string[];
    try {
      names = await readdir(this.tmpDir());
    } catch {
      return 0;
    }
    for (const name of names) {
      const p = join(this.tmpDir(), name);
      try {
        const s = await stat(p);
        if (now - s.mtimeMs > maxAgeMs) {
          await rm(p, { force: true, recursive: true });
          removed++;
        }
      } catch {
        // raced with another cleanup
      }
    }
    return removed;
  }
}
