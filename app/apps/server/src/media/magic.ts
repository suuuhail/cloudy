/**
 * File type detection from magic bytes (first-run.md §10). The declared Content-Type and file name
 * are never trusted. Accepted: images JPEG, PNG, WebP, HEIC/HEIF; video MP4, MOV, WebM. Other
 * recognised types are reported (so the error can name them) but refused at upload.
 */
import type { AssetKind } from '@cloudclipp/shared';
import { ACCEPTED_IMAGE_MIME, ACCEPTED_VIDEO_MIME } from '@cloudclipp/shared';

/** Bytes of the file head needed for detection. */
export const SNIFF_BYTES = 512;

export type DetectedFormat =
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'heic'
  | 'heif'
  | 'avif'
  | 'gif'
  | 'mp4'
  | 'mov'
  | 'webm'
  | 'mkv'
  | 'avi'
  | '3gp'
  | 'audio';

export interface DetectedType {
  format: DetectedFormat;
  kind: AssetKind | 'audio';
  mime: string;
  /** Human label for messages. */
  label: string;
  /** Accepted for upload (ACCEPTED_IMAGE_MIME / ACCEPTED_VIDEO_MIME). */
  accepted: boolean;
}

const INFO: Readonly<Record<DetectedFormat, { kind: AssetKind | 'audio'; mime: string; label: string }>> = {
  jpeg: { kind: 'image', mime: 'image/jpeg', label: 'JPEG' },
  png: { kind: 'image', mime: 'image/png', label: 'PNG' },
  webp: { kind: 'image', mime: 'image/webp', label: 'WebP' },
  heic: { kind: 'image', mime: 'image/heic', label: 'HEIC' },
  heif: { kind: 'image', mime: 'image/heif', label: 'HEIF' },
  avif: { kind: 'image', mime: 'image/avif', label: 'AVIF' },
  gif: { kind: 'image', mime: 'image/gif', label: 'GIF' },
  mp4: { kind: 'video', mime: 'video/mp4', label: 'MP4' },
  mov: { kind: 'video', mime: 'video/quicktime', label: 'MOV' },
  webm: { kind: 'video', mime: 'video/webm', label: 'WebM' },
  mkv: { kind: 'video', mime: 'video/x-matroska', label: 'MKV' },
  avi: { kind: 'video', mime: 'video/x-msvideo', label: 'AVI' },
  '3gp': { kind: 'video', mime: 'video/3gpp', label: '3GP' },
  audio: { kind: 'audio', mime: 'audio/mp4', label: 'audio-only MP4' },
};

const ACCEPTED = new Set<string>([...ACCEPTED_IMAGE_MIME, ...ACCEPTED_VIDEO_MIME]);

function make(format: DetectedFormat): DetectedType {
  const i = INFO[format];
  return { format, ...i, accepted: ACCEPTED.has(i.mime) };
}

function ascii(buf: Uint8Array, start: number, len: number): string {
  if (start + len > buf.length) return '';
  let s = '';
  for (let i = start; i < start + len; i++) s += String.fromCharCode(buf[i] ?? 0);
  return s;
}

function startsWith(buf: Uint8Array, bytes: readonly number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'mif2']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);
const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'mp71', 'avc1', 'hvc1', 'hev1', 'av01',
  'M4V ', 'M4VH', 'M4VP', 'dash', 'f4v ', 'F4V ', 'MSNV', 'mmp4', 'XAVC', 'cmfc', 'cmfv', 'mp4v', 'NDAS', 'NDSC', 'NDSH', 'NDSM', 'NDSP', 'NDSS', 'NDXC', 'NDXH', 'NDXM', 'NDXP', 'NDXS',
]);

/** ISO base media file (`ftyp` box): MP4, MOV, HEIF/HEIC/AVIF, 3GP, M4A. */
function detectIsoBmff(buf: Uint8Array): DetectedType | null {
  if (ascii(buf, 4, 4) !== 'ftyp') return null;
  const size = ((buf[0] ?? 0) << 24) | ((buf[1] ?? 0) << 16) | ((buf[2] ?? 0) << 8) | (buf[3] ?? 0);
  const major = ascii(buf, 8, 4);
  const brands = [major];
  const end = Math.min(buf.length, size > 16 ? size : 16);
  for (let off = 16; off + 4 <= end; off += 4) brands.push(ascii(buf, off, 4));
  const has = (set: Set<string>) => brands.some((b) => set.has(b));
  if (has(HEIC_BRANDS)) return make('heic');
  if (AVIF_BRANDS.has(major) || (HEIF_BRANDS.has(major) && has(AVIF_BRANDS))) return make('avif');
  if (HEIF_BRANDS.has(major)) return make('heif');
  if (major === 'qt  ') return make('mov');
  if (AUDIO_BRANDS.has(major)) return make('audio');
  if (major.startsWith('3gp') || major.startsWith('3g2')) return make('3gp');
  if (MP4_BRANDS.has(major) || has(MP4_BRANDS)) return make('mp4');
  if (brands.includes('qt  ')) return make('mov');
  return null;
}

/** Reads an EBML variable-length integer; returns [value, length] or null. */
function readVint(buf: Uint8Array, pos: number, keepMarker: boolean): [number, number] | null {
  const first = buf[pos];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || pos + len > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  for (let i = 1; i < len; i++) value = value * 256 + (buf[pos + i] ?? 0);
  return [value, len];
}

/** Matroska / WebM: EBML header with a DocType element (0x4282). */
function detectEbml(buf: Uint8Array): DetectedType | null {
  if (!startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  const headerSize = readVint(buf, 4, false);
  if (!headerSize) return make('mkv');
  let pos = 4 + headerSize[1];
  const end = Math.min(buf.length, pos + headerSize[0]);
  while (pos < end) {
    const id = readVint(buf, pos, true);
    if (!id) break;
    const size = readVint(buf, pos + id[1], false);
    if (!size) break;
    const dataStart = pos + id[1] + size[1];
    if (id[0] === 0x4282) {
      const docType = ascii(buf, dataStart, Math.min(size[0], 16)).replace(/\0+$/, '');
      return docType === 'webm' ? make('webm') : make('mkv');
    }
    pos = dataStart + size[0];
  }
  return make('mkv');
}

/** Detects the type of a file from its first bytes (SNIFF_BYTES is enough). Null when unknown. */
export function detectMediaType(head: Uint8Array): DetectedType | null {
  if (startsWith(head, [0xff, 0xd8, 0xff])) return make('jpeg');
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return make('png');
  if (ascii(head, 0, 6) === 'GIF87a' || ascii(head, 0, 6) === 'GIF89a') return make('gif');
  if (ascii(head, 0, 4) === 'RIFF') {
    const sub = ascii(head, 8, 4);
    if (sub === 'WEBP') return make('webp');
    if (sub === 'AVI ') return make('avi');
    return null;
  }
  return detectIsoBmff(head) ?? detectEbml(head);
}
