/**
 * Media errors. Each carries the HTTP status and stable code the API maps it to
 * (api/routes/media.ts `mediaProblem()`), and a user-facing message that never contains secrets or
 * file-system paths.
 */
export type MediaErrorCode =
  | 'unsupported_media_type'
  | 'too_large'
  | 'empty_upload'
  | 'missing_file'
  | 'bad_multipart'
  | 'unreadable_media'
  | 'not_found'
  | 'channel_not_found'
  | 'asset_in_use'
  | 'asset_in_history'
  | 'media_freed'
  | 'nothing_to_fix'
  | 'range_not_satisfiable'
  | 'public_url_not_configured'
  | 'workers_unavailable'
  | 'media_tools_unavailable';

const STATUS: Readonly<Record<MediaErrorCode, number>> = {
  unsupported_media_type: 415,
  too_large: 413,
  empty_upload: 400,
  missing_file: 400,
  bad_multipart: 400,
  unreadable_media: 422,
  not_found: 404,
  channel_not_found: 404,
  asset_in_use: 409,
  asset_in_history: 409,
  media_freed: 410,
  nothing_to_fix: 422,
  range_not_satisfiable: 416,
  public_url_not_configured: 409,
  workers_unavailable: 503,
  media_tools_unavailable: 503,
};

export class MediaError extends Error {
  readonly code: MediaErrorCode;
  readonly status: number;
  /** Extra non-secret facts for the problem body (e.g. `{ maxBytes }`). */
  readonly extra: Record<string, unknown> | undefined;

  constructor(code: MediaErrorCode, message: string, opts: { extra?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'MediaError';
    this.code = code;
    this.status = STATUS[code];
    this.extra = opts.extra;
  }
}

export class RangeNotSatisfiableError extends MediaError {
  readonly size: number;
  constructor(size: number) {
    super('range_not_satisfiable', 'The requested byte range is outside the file.', { extra: { size } });
    this.name = 'RangeNotSatisfiableError';
    this.size = size;
  }
}

export function isMediaError(err: unknown): err is MediaError {
  return err instanceof MediaError;
}

/** Failure of an external tool (ffmpeg / ffprobe). `stderrTail` is for logs only, never for users. */
export class ToolError extends Error {
  readonly tool: string;
  readonly exitCode: number | null;
  readonly stderrTail: string;
  readonly reason: 'exit' | 'timeout' | 'aborted' | 'missing' | 'spawn';
  constructor(tool: string, reason: ToolError['reason'], opts: { exitCode?: number | null; stderrTail?: string; cause?: unknown } = {}) {
    super(`${tool} ${reason}${opts.exitCode !== undefined && opts.exitCode !== null ? ` (exit ${opts.exitCode})` : ''}`, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ToolError';
    this.tool = tool;
    this.reason = reason;
    this.exitCode = opts.exitCode ?? null;
    this.stderrTail = opts.stderrTail ?? '';
  }
}
