/**
 * Request/response validation with the shared zod schemas (first-run.md §8).
 *
 *   const body = await parseJson(c, createPieceBodySchema);
 *   const query = parseQuery(c, listDeliveriesQuerySchema);
 *   const id = uuidParam(c, 'id');
 *   return respond(c, deliveryDetailResponseSchema, data);       // validates the outgoing body too
 */
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { isUuid, JSON_MAX_NESTING, jsonNesting } from '../db/index';
import { ProblemError, problems, zodToFieldErrors } from './problem';

const MAX_JSON_BYTES = 1024 * 1024;

export async function parseJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const len = Number(c.req.header('content-length') ?? '0');
  if (len > MAX_JSON_BYTES) throw new ProblemError(413, 'Payload too large', { detail: 'JSON bodies are limited to 1 MB.' });
  let raw: unknown;
  try {
    const text = await c.req.text();
    // The header can be absent (a chunked body) or wrong: count what was really read.
    if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) throw new ProblemError(413, 'Payload too large', { detail: 'JSON bodies are limited to 1 MB.' });
    raw = text === '' ? {} : (JSON.parse(text) as unknown);
  } catch (err) {
    if (err instanceof ProblemError) throw err;
    throw problems.badRequest('The body is not valid JSON.', { code: 'malformed_json' });
  }
  // A JSON column on MariaDB takes at most JSON_MAX_NESTING levels of objects and arrays (the
  // server refuses more with an unexplained CHECK failure). Nothing a person writes comes near
  // it, so a deeper body is refused here, whichever field would have been stored.
  if (jsonNesting(raw) > JSON_MAX_NESTING) {
    throw problems.unprocessable(`This request nests lists and objects more than ${JSON_MAX_NESTING} levels deep, which cannot be saved.`, { code: 'json_too_deep' });
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ProblemError(400, 'Invalid request', { detail: 'Some fields are invalid.', code: 'invalid_request', errors: zodToFieldErrors(r.error) });
  return r.data;
}

export function parseQuery<S extends z.ZodType>(c: Context, schema: S): z.output<S> {
  const url = new URL(c.req.url);
  const raw: Record<string, string | string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(key);
    raw[key] = all.length > 1 ? all : (all[0] ?? '');
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ProblemError(400, 'Invalid query', { detail: 'Some query parameters are invalid.', code: 'invalid_query', errors: zodToFieldErrors(r.error, 'query') });
  return r.data;
}

/**
 * An id from the path. Ids are stored and compared byte for byte in lower case (db/index.ts
 * isUuid), so an id in upper case is not found, the same as any other id that matches no row.
 */
export function uuidParam(c: Context, name: string): string {
  const v = c.req.param(name);
  if (!isUuid(v)) throw problems.notFound();
  return v;
}

/**
 * Sends `data` as JSON after validating it against the response schema. A mismatch is a server bug:
 * it is logged and answered with 500 rather than sending an off-contract body.
 */
export function respond<S extends z.ZodType>(c: Context, schema: S, data: z.input<S>, status: ContentfulStatusCode = 200): Response {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new ProblemError(500, 'Response did not match its schema', {
      detail: 'The server produced an invalid response. Check the server log.',
      code: 'response_contract',
      cause: r.error,
    });
  }
  return c.json(r.data as object, status);
}
