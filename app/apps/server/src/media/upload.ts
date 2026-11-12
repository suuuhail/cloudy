/**
 * Streaming upload helpers (first-run.md §10):
 * - `receiveSingleFile()` parses a multipart/form-data request with busboy and hands the one file
 *   part (field `file`) to a handler as a stream, without buffering it;
 * - `UploadInspector` is the Transform the file flows through on its way to disk: it hashes
 *   (sha256), counts bytes, detects the type from the first bytes and enforces the size caps.
 */
import { createHash, type Hash } from 'node:crypto';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import busboy from 'busboy';
import { MEDIA_UPLOAD_FIELD, type AssetKind } from '@cloudclipp/shared';
import { MediaError } from './errors';
import { detectMediaType, SNIFF_BYTES, type DetectedType } from './magic';

export interface UploadLimits {
  imageMaxBytes: number;
  videoMaxBytes: number;
}

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${Math.round(mb / 102.4) / 10} GB` : `${Math.round(mb * 10) / 10} MB`;
}

export function tooLarge(kind: AssetKind, limit: number): MediaError {
  return new MediaError('too_large', `${kind === 'image' ? 'Images' : 'Videos'} can be at most ${formatMb(limit)}.`, { extra: { maxBytes: limit, kind } });
}

/** Hash + count + type detection + size cap, as a pass-through Transform. */
export class UploadInspector extends Transform {
  readonly #hash: Hash = createHash('sha256');
  readonly #limits: UploadLimits;
  #head: Buffer[] = [];
  #headBytes = 0;
  #detected: DetectedType | null = null;
  #detectDone = false;
  bytes = 0;

  constructor(limits: UploadLimits) {
    super();
    this.#limits = limits;
  }

  get detected(): DetectedType | null {
    return this.#detected;
  }

  /** Hex sha256 of everything that passed through (call after the stream finished). */
  digest(): string {
    return this.#hash.digest('hex');
  }

  #capFor(): { kind: AssetKind; limit: number } {
    if (this.#detected?.kind === 'image') return { kind: 'image', limit: this.#limits.imageMaxBytes };
    return { kind: 'video', limit: Math.max(this.#limits.videoMaxBytes, this.#limits.imageMaxBytes) };
  }

  #detect(final: boolean): MediaError | null {
    if (this.#detectDone) return null;
    if (!final && this.#headBytes < SNIFF_BYTES) return null;
    this.#detectDone = true;
    const head = Buffer.concat(this.#head).subarray(0, SNIFF_BYTES);
    this.#head = [];
    const d = detectMediaType(head);
    if (!d) return new MediaError('unsupported_media_type', 'This file type is not supported. Upload a JPEG, PNG, WebP or HEIC image, or an MP4, MOV or WebM video.');
    if (!d.accepted || d.kind === 'audio') {
      return new MediaError('unsupported_media_type', `${d.label} files are not supported. Upload a JPEG, PNG, WebP or HEIC image, or an MP4, MOV or WebM video.`, {
        extra: { detected: d.label },
      });
    }
    this.#detected = d;
    return null;
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    if (!this.#detectDone) {
      this.#head.push(chunk);
      this.#headBytes += chunk.length;
      const err = this.#detect(false);
      if (err) return cb(err);
    }
    const { kind, limit } = this.#capFor();
    if (this.bytes > limit) return cb(tooLarge(this.#detected ? kind : 'video', limit));
    this.#hash.update(chunk);
    cb(null, chunk);
  }

  override _flush(cb: TransformCallback): void {
    if (this.bytes === 0) return cb(new MediaError('empty_upload', 'The file is empty.'));
    const err = this.#detect(true);
    if (err) return cb(err);
    const { kind, limit } = this.#capFor();
    if (this.bytes > limit) return cb(tooLarge(kind, limit));
    cb();
  }
}

export interface FileInfo {
  filename: string | null;
  mimeType: string | null;
}

/**
 * Parses a multipart body and calls `handle` with the stream of the single file part named
 * `MEDIA_UPLOAD_FIELD`. Other parts are drained and ignored. The source is destroyed as soon as the
 * handler fails (e.g. a too-large or unsupported file), so the rest of the body is not read.
 */
export function receiveSingleFile<T>(
  source: Readable,
  contentType: string,
  maxFileBytes: number,
  handle: (file: Readable, info: FileInfo) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let parser: busboy.Busboy;
    try {
      parser = busboy({
        headers: { 'content-type': contentType },
        limits: { files: 1, fileSize: maxFileBytes + 1, fields: 20, fieldSize: 64 * 1024, parts: 40, headerPairs: 50 },
      });
    } catch (err) {
      reject(new MediaError('bad_multipart', 'The upload must be multipart/form-data with a "file" field.', { cause: err }));
      return;
    }
    let settled = false;
    let handled: Promise<T> | null = null;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      source.unpipe(parser);
      source.destroy();
      parser.destroy();
      reject(err instanceof Error ? err : new MediaError('bad_multipart', 'The upload could not be read.'));
    };
    parser.on('file', (name: string, file: Readable, info: busboy.FileInfo) => {
      if (name !== MEDIA_UPLOAD_FIELD || handled) {
        file.resume();
        return;
      }
      file.on('limit', () => file.destroy(tooLarge('video', maxFileBytes)));
      handled = handle(file, { filename: info.filename ?? null, mimeType: info.mimeType ?? null });
      handled.catch(fail);
    });
    parser.on('error', (err: unknown) => fail(err instanceof MediaError ? err : new MediaError('bad_multipart', 'The upload could not be read.', { cause: err })));
    parser.on('close', () => {
      if (settled) return;
      if (!handled) {
        fail(new MediaError('missing_file', `No file was sent. Use the multipart field "${MEDIA_UPLOAD_FIELD}".`));
        return;
      }
      handled.then(
        (v) => {
          if (settled) return;
          settled = true;
          resolve(v);
        },
        (err: unknown) => fail(err),
      );
    });
    source.on('error', (err: unknown) => fail(new MediaError('bad_multipart', 'The upload was interrupted.', { cause: err })));
    source.pipe(parser);
  });
}
