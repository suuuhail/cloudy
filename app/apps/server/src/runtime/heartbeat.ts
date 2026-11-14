/**
 * A heartbeat file in DATA_DIR/heartbeat: how the website, which does no background work on
 * Hostinger (ADR 0002), knows that the cron publisher is alive. The publisher rewrites its file
 * every few seconds while it runs; /api/healthz reads the file's time (docs/PLAN.md §3.3).
 *
 * A file, not a table: it holds nothing but a time, both programs see DATA_DIR, and a database
 * that is down must not make the publisher look dead (healthz reports the database separately).
 * The file holds no secret and no path.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Heartbeat {
  at: Date;
  pid: number;
}

const NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;

function fileOf(dataDir: string, name: string): string {
  if (!NAME_RE.test(name)) throw new Error('heartbeat: invalid name');
  return join(dataDir, 'heartbeat', `${name}.json`);
}

/** Writes the heartbeat (to a temporary file, then renamed over the old one, so a reader never sees half of it). */
export async function writeHeartbeat(dataDir: string, name: string, now: Date = new Date()): Promise<void> {
  const file = fileOf(dataDir, name);
  await mkdir(join(dataDir, 'heartbeat'), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ at: now.toISOString(), pid: process.pid }));
  await rename(tmp, file);
}

/** The last heartbeat, or null when there is none or the file cannot be read. */
export async function readHeartbeat(dataDir: string, name: string): Promise<Heartbeat | null> {
  try {
    const raw = JSON.parse(await readFile(fileOf(dataDir, name), 'utf8')) as { at?: unknown; pid?: unknown };
    const at = typeof raw.at === 'string' ? new Date(raw.at) : null;
    if (!at || Number.isNaN(at.getTime())) return null;
    return { at, pid: typeof raw.pid === 'number' ? raw.pid : 0 };
  } catch {
    return null;
  }
}

/** The publisher's heartbeat name. */
export const PUBLISHER_HEARTBEAT = 'publisher';
