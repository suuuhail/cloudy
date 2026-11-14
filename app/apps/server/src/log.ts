/**
 * pino logging (first-run.md §12).
 *
 * - JSON logs; pretty output when stdout is a terminal (pino-pretty).
 * - Correlation ids: use child loggers, e.g. `log.child({ delivery_id, attempt_id, job_id })`.
 * - Redaction: values of `authorization`, `access_token`, `refresh_token`, `client_secret`, `code`
 *   and `token` fields are replaced **wherever they appear** (any depth, any case, camelCase or
 *   snake_case), plus a few more secret-looking keys; the same secrets inside strings
 *   (`access_token=…`, `Bearer …`) are masked too.
 */
import pino, { type Logger, type LoggerOptions } from 'pino';
import { BUNDLED } from './config/paths';
import { SECRET_FIELD_NAMES } from '@cloudclipp/shared';

export type { Logger } from 'pino';

export const REDACTED = '[redacted]';

const normalise = (k: string) => k.toLowerCase().replace(/[-_]/g, '');

/** Normalised (lowercase, no `_`/`-`) secret key names. */
export const SECRET_KEYS: ReadonlySet<string> = new Set([
  ...SECRET_FIELD_NAMES.map(normalise),
  'idtoken',
  'password',
  'cookie',
  'setcookie',
  'clientsecret',
  'secret',
  'authsecret',
  'cloudclippkek',
  'kek',
  'apikey',
  'xapikey',
  'codeverifier',
  'sessiontoken',
  // Connection strings carry the database password.
  'databaseurl',
  'appdatabaseurl',
  'workerdatabaseurl',
]);

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(normalise(key));
}

const STRING_PATTERNS: [RegExp, string][] = [
  [/\b(access_token|refresh_token|client_secret|id_token|code|token|code_verifier)=([^&\s"']+)/gi, `$1=${REDACTED}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${REDACTED}`],
  // The password in a connection URL: scheme://user:password@host. The scheme is length-bounded so
  // the pattern stays linear on any input; the password runs to the last "@" before the path, so
  // one that contains "@" or a quote is masked whole.
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]*):[^\s/]+@/gi, `$1:${REDACTED}@`],
  // A signed media link (/m/<payload>.<signature>) works for anyone who holds it until it expires.
  // A platform may echo it with JSON-escaped (\/) or URL-encoded (%2F) slashes.
  [/(?:\\?\/|%2F)m(?:\\?\/|%2F)[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)?/gi, `/m/${REDACTED}`],
  [/("(?:access_token|refresh_token|client_secret|id_token|accessToken|refreshToken|clientSecret|token|code)"\s*:\s*)"[^"]*"/g, `$1"${REDACTED}"`],
];

/** Masks secrets embedded in a string (URLs, headers, JSON excerpts). */
export function redactString(s: string): string {
  let out = s;
  for (const [re, rep] of STRING_PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Longest reason text kept on a delivery, a channel or a state change. */
export const REASON_MAX = 1000;

/**
 * A reason as it may be stored and shown: secrets masked and the length bounded. Reasons often
 * carry words a platform wrote (its error message), which is text we do not control.
 */
export function cleanReason(reason: string): string {
  const masked = redactString(reason.length > REASON_MAX * 4 ? reason.slice(0, REASON_MAX * 4) : reason);
  return masked.length > REASON_MAX ? `${masked.slice(0, REASON_MAX - 3)}...` : masked;
}

/** Deep copy with secret fields replaced and secret-looking substrings masked. Handles cycles. */
export function redactDeep(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;
  if (value instanceof Date) return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, seen));
  if (value instanceof Error) {
    const out: Record<string, unknown> = { type: value.name, message: redactString(value.message) };
    if (value.stack) out.stack = redactString(value.stack);
    for (const [k, v] of Object.entries(value)) out[k] = isSecretKey(k) ? REDACTED : redactDeep(v, seen);
    if (value.cause !== undefined) out.cause = redactDeep(value.cause, seen);
    return out;
  }
  if (value instanceof Headers) {
    const out: Record<string, string> = {};
    value.forEach((v, k) => (out[k] = isSecretKey(k) ? REDACTED : redactString(v)));
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = isSecretKey(k) ? REDACTED : redactDeep(v, seen);
  return out;
}

export interface CreateLoggerOptions {
  level?: string;
  /** Force pretty output on/off (default: when stdout is a TTY). */
  pretty?: boolean;
  /** Write to this destination instead of stdout (tests capture lines with it). */
  destination?: pino.DestinationStream;
  base?: Record<string, unknown>;
}

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const options: LoggerOptions = {
    level: opts.level ?? 'info',
    base: opts.base ?? { service: 'cloudclipp' },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Static paths first (cheap); the formatter below covers every depth.
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'headers.authorization', 'headers.cookie'], censor: REDACTED },
    serializers: { err: (e: unknown) => redactDeep(e) },
    formatters: {
      log: (obj) => redactDeep(obj) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const scrubbed = args.map((a) => (typeof a === 'string' ? redactString(a) : a)) as Parameters<typeof method>;
        method.apply(this, scrubbed);
      },
    },
  };
  if (opts.destination) return redactChildBindings(pino(options, opts.destination));
  // The deploy build leaves pino-pretty out: there, logs are always JSON.
  const pretty = !BUNDLED && (opts.pretty ?? Boolean(process.stdout.isTTY));
  if (pretty) {
    return redactChildBindings(
      pino({ ...options, transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname,service' } } }),
    );
  }
  return redactChildBindings(pino(options));
}

/**
 * pino serialises child bindings once, outside `formatters.log`; scrub them on the way in. Children
 * inherit this `child` from the root instance through the prototype chain.
 */
function redactChildBindings(logger: Logger): Logger {
  const original = logger.child as unknown as (this: unknown, bindings: pino.Bindings, options?: pino.ChildLoggerOptions) => Logger;
  const child = function (this: unknown, bindings: pino.Bindings, options?: pino.ChildLoggerOptions): Logger {
    return original.call(this, redactDeep(bindings) as pino.Bindings, options);
  };
  logger.child = child as unknown as Logger["child"];
  return logger;
}

let processLogger: Logger | undefined;

export function setLogger(l: Logger): void {
  processLogger = l;
}

/** Process logger (a silent logger until main.ts sets one, so library code can always log). */
export function getLogger(): Logger {
  processLogger ??= pino({ level: 'silent' });
  return processLogger;
}
