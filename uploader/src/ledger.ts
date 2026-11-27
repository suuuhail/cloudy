/**
 * `cloudy-ledger.json`, next to a batch's posts.json: what cloudy-push has done for the batch
 * (the file each video became in Cloudy, the planned times, each post's id, state and live link).
 *
 * Cloudy stays the source of truth; the ledger is the PC's copy, for the person and for Claude.
 * Losing it is harmless: clientRefs give the same posts back and nothing is posted twice.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from './zod';

const postSchema = z.object({
  clipId: z.string(),
  channelId: z.string(),
  channel: z.string(),
  platform: z.enum(['instagram', 'youtube', 'facebook']),
  clientRef: z.string(),
  pieceId: z.string().nullable(),
  deliveryId: z.string().nullable(),
  plannedAt: z.string().nullable(),
  state: z.string().nullable(),
  dueAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
  permalink: z.string().nullable(),
  error: z.string().nullable(),
  updatedAt: z.string(),
});
export type LedgerPost = z.output<typeof postSchema>;

const ledgerSchema = z.object({
  version: z.literal(1),
  campaignId: z.string(),
  campaign: z.string(),
  batch: z.string(),
  baseUrl: z.string(),
  assets: z.record(z.string(), z.object({ assetId: z.string(), file: z.string(), uploadedAt: z.string() })),
  plan: z.object({ createdAt: z.string(), entries: z.array(z.object({ clipId: z.string(), channelId: z.string(), at: z.string().nullable() })) }).nullable(),
  posts: z.record(z.string(), postSchema),
});
export type Ledger = z.output<typeof ledgerSchema>;

export const LEDGER_FILE = 'cloudy-ledger.json';

export const postKey = (clipId: string, channelId: string): string => `${clipId}|${channelId}`;

export function loadLedger(dir: string, init: Pick<Ledger, 'campaignId' | 'campaign' | 'batch' | 'baseUrl'>): Ledger {
  const p = join(dir, LEDGER_FILE);
  if (!existsSync(p)) return { version: 1, ...init, assets: {}, plan: null, posts: {} };
  const parsed = ledgerSchema.safeParse(JSON.parse(readFileSync(p, 'utf8')));
  if (!parsed.success) throw new Error(`${p} is damaged. Rename it and run the command again: Cloudy gives the same posts back`);
  const l = parsed.data;
  if (l.campaignId !== init.campaignId || l.baseUrl !== init.baseUrl) {
    throw new Error(`${p} belongs to another campaign or Cloudy (${l.campaign} at ${l.baseUrl}). Move it away if this batch changed campaign`);
  }
  return l;
}

/** Written whole to a temporary file, then moved over the old one, so a crash never leaves half a ledger. */
export function saveLedger(dir: string, ledger: Ledger): void {
  const p = join(dir, LEDGER_FILE);
  writeFileSync(`${p}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(`${p}.tmp`, p);
}
