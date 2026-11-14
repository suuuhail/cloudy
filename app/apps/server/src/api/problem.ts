/**
 * application/problem+json errors (first-run.md §8, RFC 9457): `type`, `title`, `status`, `detail`,
 * `errors[]` for field problems, plus an optional stable `code`. Route handlers throw ProblemError
 * (or one of the helpers); the app error handler turns everything else into a safe 500.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { PROBLEM_CONTENT_TYPE, TransitionError, type ProblemDetails, type ProblemFieldError } from '@cloudclipp/shared';
import { ConnectorError, NotImplementedError } from '../connectors/sdk';
import { JsonNotStorableError } from '../db/index';
import type { Logger } from '../log';

export class ProblemError extends Error {
  readonly status: number;
  readonly title: string;
  readonly detail: string | undefined;
  readonly type: string;
  readonly code: string | undefined;
  readonly errors: ProblemFieldError[] | undefined;
  readonly extra: Record<string, unknown> | undefined;

  constructor(
    status: number,
    title: string,
    opts: { detail?: string; type?: string; code?: string; errors?: ProblemFieldError[]; extra?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(opts.detail ? `${title}: ${opts.detail}` : title, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ProblemError';
    this.status = status;
    this.title = title;
    this.detail = opts.detail;
    this.type = opts.type ?? 'about:blank';
    this.code = opts.code;
    this.errors = opts.errors;
    this.extra = opts.extra;
  }

  toJSON(): ProblemDetails {
    return {
      ...(this.extra ?? {}),
      type: this.type,
      title: this.title,
      status: this.status,
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
      ...(this.code !== undefined ? { code: this.code } : {}),
      ...(this.errors !== undefined ? { errors: this.errors } : {}),
    };
  }
}

type Opts = ConstructorParameters<typeof ProblemError>[2];

export const problems = {
  badRequest: (detail?: string, opts: Opts = {}) => new ProblemError(400, 'Bad request', { ...opts, ...(detail ? { detail } : {}) }),
  unauthorized: (detail = 'Sign in to continue.') => new ProblemError(401, 'Not signed in', { detail, code: 'unauthenticated' }),
  forbidden: (detail?: string, opts: Opts = {}) => new ProblemError(403, 'Forbidden', { ...opts, ...(detail ? { detail } : {}) }),
  notFound: (what = 'Resource') => new ProblemError(404, 'Not found', { detail: `${what} not found.`, code: 'not_found' }),
  conflict: (detail: string, opts: Opts = {}) => new ProblemError(409, 'Conflict', { ...opts, detail }),
  /** I7: edits refused while a part is being committed or has an unknown attempt. */
  publishingInProgress: () => new ProblemError(409, 'Publishing in progress', { detail: 'publishing in progress', code: 'publishing_in_progress' }),
  unprocessable: (detail: string, opts: Opts = {}) => new ProblemError(422, 'Unprocessable', { ...opts, detail }),
  notImplemented: (detail: string) => new ProblemError(501, 'Not implemented', { detail, code: 'not_implemented' }),
  badGateway: (detail: string, opts: Opts = {}) => new ProblemError(502, 'Platform error', { ...opts, detail }),
};

export function zodToFieldErrors(err: z.ZodError, prefix?: string): ProblemFieldError[] {
  return err.issues.map((i) => ({
    path: [prefix, ...i.path.map(String)].filter((p) => p !== undefined && p !== '').join('.') || '(root)',
    message: i.message,
    code: i.code,
  }));
}

export function problemResponse(c: Context, p: ProblemError | ProblemDetails): Response {
  const body = p instanceof ProblemError ? p.toJSON() : p;
  return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, { 'content-type': PROBLEM_CONTENT_TYPE });
}

/** Maps any thrown value to a problem response. Unknown errors become a generic 500 (details logged). */
export function toProblem(err: unknown, log?: Logger): ProblemError {
  if (err instanceof ProblemError) return err;
  if (err instanceof z.ZodError) return new ProblemError(400, 'Invalid request', { detail: 'Some fields are invalid.', code: 'invalid_request', errors: zodToFieldErrors(err) });
  if (err instanceof TransitionError) return new ProblemError(409, 'Not allowed in this state', { detail: err.message, code: 'invalid_transition' });
  if (err instanceof NotImplementedError) return problems.notImplemented(err.message);
  if (err instanceof ConnectorError) {
    const status = err.kind === 'validation' || err.kind === 'permission_missing' || err.kind === 'auth_revoked' || err.kind === 'auth_expired' ? 422 : 502;
    return new ProblemError(status, 'Platform refused', { detail: err.userMessage, code: err.kind, ...(err.platformCode ? { extra: { platformCode: err.platformCode } } : {}) });
  }
  // Backstop for JSON that passed validation and still cannot be stored (nested too deep): the
  // message of this error never holds the value.
  if (err instanceof JsonNotStorableError) return problems.unprocessable('Part of this request is nested too deep to be saved.', { code: 'json_too_deep' });
  if (err instanceof HTTPException) {
    return new ProblemError(err.status, err.status >= 500 ? 'Server error' : 'Request error', { detail: err.message || undefined });
  }
  log?.error({ err }, 'unhandled error');
  return new ProblemError(500, 'Internal server error', { detail: 'Something went wrong. Check the server log.', code: 'internal' });
}
