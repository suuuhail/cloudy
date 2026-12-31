/**
 * Environment configuration schema (first-run.md §4). `.env.example` is generated from CONFIG_VARS
 * (`npm run setup -- --example`) and a unit test keeps the two in sync.
 */
import { z } from 'zod';
import { proxyUrlProblem } from '../connectors/proxy-url';
import { databaseUrlProblem, parseDatabaseUrl } from '../db/pool';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const emptyToUndefined = (v: unknown): unknown => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** The dev MariaDB started by `npm run db:start` (scripts/dev-mariadb.ts). */
export const DEV_DATABASE_URL = 'mysql://root:cloudy-dev-only@127.0.0.1:33306/cloudy';

// The message never repeats the value: it holds the password.
const mariadbUrl = z
  .string()
  .refine(
    (v) => databaseUrlProblem(v) === null,
    'must look like mysql://USER:PASSWORD@127.0.0.1:3306/DATABASE (mysql:// or mariadb://; percent-encode special characters in the password, such as # as %23 and @ as %40; no ?options)',
  );

const httpUrl = z
  .string()
  .refine((v) => URL.canParse(v) && /^https?:$/.test(new URL(v).protocol), 'must be an http(s) URL');

const port = z.coerce.number().int().min(1).max(65535);

/** Where the app runs: on this PC, or on Hostinger web hosting (docs/PLAN.md §3.1). */
export const HOSTING_MODES = ['local', 'hostinger'] as const;
export type HostingMode = (typeof HOSTING_MODES)[number];

const base64Key32 = z.string().refine((v) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v.trim())) return false;
  return Buffer.from(v.trim(), 'base64').length === 32;
}, 'must be 32 random bytes encoded as base64 (run npm run setup)');

export const configSchema = z
  .object({
    HOSTING: z.preprocess(emptyToUndefined, z.enum(HOSTING_MODES).default('local')),
    DATABASE_URL: mariadbUrl.default(DEV_DATABASE_URL),
    // Optional second login for the running app (web and publisher). Absent or empty: the app
    // runs on DATABASE_URL, which is the default and always enough.
    APP_DATABASE_URL: z.preprocess(emptyToUndefined, mariadbUrl.optional()),
    PORT: port.default(8787),
    APP_URL: httpUrl.default('http://localhost:5173'),
    MEDIA_PORT: port.default(8788),
    MEDIA_PUBLIC_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine((v) => URL.canParse(v) && new URL(v).protocol === 'https:', 'must be an https:// URL (the public tunnel to MEDIA_PORT)')
        .transform((v) => v.replace(/\/+$/, ''))
        .optional(),
    ),
    // A server of our own that forwards GET/HEAD /m/… to this site, so platforms that download
    // media (Instagram) fetch it from the relay's address instead of this server's (ADR 0008).
    // Used only when media is served on the main address (MEDIA_PUBLIC_URL empty, https APP_URL).
    MEDIA_RELAY_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine((v) => {
          if (!URL.canParse(v)) return false;
          const u = new URL(v);
          return u.protocol === 'https:' && u.username === '' && u.password === '' && u.search === '' && u.hash === '' && /^\/*$/.test(u.pathname);
        }, 'must be an https:// address with nothing after the host, for example https://media.example.com')
        .transform((v) => new URL(v).origin)
        .optional(),
    ),
    CLOUDCLIPP_KEK: base64Key32,
    AUTH_SECRET: z.string().min(32, 'must be at least 32 characters (run npm run setup)'),
    // The one-time key the sign-up screen asks for (PLAN §3.5). Never logged, never sent back.
    SETUP_KEY: z.preprocess(emptyToUndefined, z.string().min(24, 'must be at least 24 characters').optional()),
    // The storage cap (MB) a new invited user's workspace gets (ADR 0009 §3). The owner has none.
    USER_STORAGE_LIMIT_MB: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(10_000_000).default(5120)),
    // Dead-man switch: fetched (GET) at the end of every publisher run (PLAN §3.3).
    HEARTBEAT_PING_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine((v) => URL.canParse(v) && new URL(v).protocol === 'https:', 'must be an https:// URL')
        .optional(),
    ),
    // Every request to a platform leaves through this HTTP(S) proxy (docs/adr/0008-outbound-proxy.md).
    // It holds the proxy's user name and password: never logged, never sent back. A problem message
    // describes what is wrong and never repeats the value.
    OUTBOUND_PROXY_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .superRefine((v, ctx) => {
          const problem = proxyUrlProblem(v);
          if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
        })
        .optional(),
    ),
    // The country the proxy must exit in (two letters, e.g. US). Only the doctor reads it.
    OUTBOUND_PROXY_COUNTRY: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^[A-Za-z]{2}$/, 'must be a two-letter country code such as US')
        .transform((v) => v.toUpperCase())
        .optional(),
    ),
    DATA_DIR: z.preprocess(emptyToUndefined, z.string().default('./.data')),
    FFMPEG_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
    FFPROBE_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
    INSTAGRAM_GRAPH_VERSION: z
      .string()
      .regex(/^v\d+\.\d+$/, 'must look like v27.0')
      .default('v27.0'),
    LINKEDIN_API_VERSION: z
      .string()
      .regex(/^\d{6}$/, 'must look like 202610 (YYYYMM)')
      .default('202610'),
    // Default: on locally, off on Hostinger.
    ENABLE_SANDBOX: z.preprocess(emptyToUndefined, z.stringbool().optional()),
    // Off unless switched on, everywhere (ADR 0023 §2). Needs the Sandbox: see `guestLogin` in index.ts.
    ENABLE_GUEST_LOGIN: z.preprocess(emptyToUndefined, z.stringbool().default(false)),
    LOG_LEVEL: z.preprocess(emptyToUndefined, z.enum(LOG_LEVELS).default('info')),
  })
  .refine((c) => c.PORT !== c.MEDIA_PORT, { path: ['MEDIA_PORT'], message: 'must differ from PORT' })
  // The relay forwards to APP_URL/m/…, which exists only with media on the main address.
  .refine((c) => c.MEDIA_RELAY_URL === undefined || c.MEDIA_PUBLIC_URL === undefined, {
    path: ['MEDIA_RELAY_URL'],
    message: 'leave empty when MEDIA_PUBLIC_URL is set: the relay forwards to APP_URL/m/…, which is served only when MEDIA_PUBLIC_URL is empty',
  })
  .refine((c) => c.MEDIA_RELAY_URL === undefined || c.APP_URL.startsWith('https://'), {
    path: ['MEDIA_RELAY_URL'],
    message: 'needs an https:// APP_URL: the relay forwards to APP_URL/m/…',
  })
  // On the public internet nothing may run on a development default (plan item H13), and nobody
  // may be able to claim the install without the setup key (H1).
  .superRefine((c, ctx) => {
    if (c.HOSTING !== 'hostinger') return;
    const issue = (name: string, message: string) => ctx.addIssue({ code: 'custom', path: [name], message });
    if (!c.APP_URL.startsWith('https://')) issue('APP_URL', 'must be the https:// address of the site when HOSTING=hostinger');
    if (c.DATABASE_URL === DEV_DATABASE_URL) issue('DATABASE_URL', 'required when HOSTING=hostinger (the development default is not allowed)');
    if (!c.SETUP_KEY) issue('SETUP_KEY', 'required when HOSTING=hostinger: without it anyone could create the owner account');
    // Windows drive paths count as absolute too, so a rehearsal on this PC works.
    if (!/^(\/|[A-Za-z]:[\\/])/.test(c.DATA_DIR)) issue('DATA_DIR', 'must be a full path when HOSTING=hostinger (the web app and cron start in different folders)');
  })
  // Two logins, one database: the restricted login must reach the tables DATABASE_URL owns.
  .refine(
    (c) => {
      const app = c.APP_DATABASE_URL;
      // A malformed URL is reported by its own field; nothing to compare then.
      if (app === undefined || databaseUrlProblem(app) !== null || databaseUrlProblem(c.DATABASE_URL) !== null) return true;
      return parseDatabaseUrl(app).database === parseDatabaseUrl(c.DATABASE_URL).database;
    },
    { path: ['APP_DATABASE_URL'], message: 'must name the same database as DATABASE_URL (only the user and password differ)' },
  )
  // A country with no proxy is a half-made setup: refuse to start, rather than post from this
  // server's own address while the owner believes the proxy is on.
  .refine((c) => c.OUTBOUND_PROXY_COUNTRY === undefined || c.OUTBOUND_PROXY_URL !== undefined, {
    path: ['OUTBOUND_PROXY_COUNTRY'],
    message: 'needs OUTBOUND_PROXY_URL: it names the country that proxy must exit in',
  });

export type EnvConfig = z.output<typeof configSchema>;
export type ConfigKey = keyof z.input<typeof configSchema>;

/** Documentation for every variable; drives `.env.example` and the setup CLI. */
export interface ConfigVarDoc {
  name: ConfigKey;
  /** Value written to .env.example (empty = leave unset / generated). */
  example: string;
  description: string;
  generated?: boolean;
}

export const CONFIG_VARS: readonly ConfigVarDoc[] = [
  {
    name: 'HOSTING',
    example: 'local',
    description:
      'local (this PC: one process does everything) or hostinger (the website only answers requests; publishing runs from the cron job dist/engine-tick.js; signed media is served on the main address; the web app is always served). hostinger needs an https APP_URL, a real DATABASE_URL, SETUP_KEY and a full-path DATA_DIR.',
  },
  {
    name: 'DATABASE_URL',
    example: DEV_DATABASE_URL,
    description:
      'MariaDB connection (the example is the dev server of npm run db:start). On Hostinger: mysql://USER:PASSWORD@127.0.0.1:3306/DATABASE, with special characters in the password percent-encoded. This is the login that owns the tables: migrations, setup and the doctor use it. With APP_DATABASE_URL left empty the running app uses it too (the default; one login is enough).',
  },
  {
    name: 'APP_DATABASE_URL',
    example: '',
    description:
      'Optional second login for the running app (web and publisher), same database as DATABASE_URL: mysql://APP_USER:PASSWORD@127.0.0.1:3306/DATABASE. Give that user only SELECT, INSERT, UPDATE and DELETE on the database, so the running app cannot drop or alter tables or change triggers. Leave empty to run everything on DATABASE_URL.',
  },
  { name: 'PORT', example: '8787', description: 'App + API port. Keep private: never expose it through a tunnel.' },
  { name: 'APP_URL', example: 'http://localhost:5173', description: 'URL the owner opens; used for OAuth redirects, links and the Origin check. Use http://localhost:8787 with npm run build/start.' },
  { name: 'MEDIA_PORT', example: '8788', description: 'Separate listener that serves only GET/HEAD /m/:token (signed media). The only port a tunnel should expose.' },
  { name: 'MEDIA_PUBLIC_URL', example: '', description: 'Public https base that reaches MEDIA_PORT (e.g. a Cloudflare quick tunnel to http://localhost:8788). Required for Instagram. Leave empty on Hostinger: signed media is then served at APP_URL/m/… and no second port is opened.' },
  {
    name: 'MEDIA_RELAY_URL',
    example: '',
    description:
      'Optional, with MEDIA_PUBLIC_URL empty: the https address of a relay that forwards GET/HEAD /m/… to APP_URL/m/… (for example https://media.cloudy.vernatix.com on the US proxy server, docs/us-proxy-server.md). Instagram then downloads media from the relay instead of from this server. Leave empty to have Instagram download from APP_URL.',
  },
  { name: 'CLOUDCLIPP_KEK', example: '', description: 'Base64 32-byte key-encryption key (generated by npm run setup). Back it up separately: losing it forces every channel to reconnect.', generated: true },
  { name: 'AUTH_SECRET', example: '', description: 'Better Auth secret (generated by npm run setup).', generated: true },
  { name: 'SETUP_KEY', example: '', description: 'One-time key the sign-up screen asks for before the owner account can be created (at least 24 characters). Required on Hostinger; optional locally. It does nothing once the owner exists: later accounts need an invite link from the owner.' },
  { name: 'USER_STORAGE_LIMIT_MB', example: '5120', description: 'How much media (MB) a newly invited user may keep in Cloudy. The owner can change it per user on the Users page; the owner has no limit.' },
  { name: 'HEARTBEAT_PING_URL', example: '', description: 'Optional https address fetched at the end of every publisher run (a dead-man switch such as a Healthchecks.io check), so you get an email if cron stops.' },
  {
    name: 'OUTBOUND_PROXY_URL',
    example: '',
    description:
      'Optional HTTP or HTTPS proxy that every request to YouTube, Instagram and LinkedIn leaves through, for example http://USER:PASSWORD@HOST:PORT (percent-encode special characters in the password; SOCKS is not supported). It holds the proxy login, so it belongs in hPanel and in local .env files only. With it set and the proxy down, posts wait and retry; they are never sent from this server\'s own address. Set it for the website and for the cron publisher.',
  },
  { name: 'OUTBOUND_PROXY_COUNTRY', example: '', description: 'Optional two-letter country the proxy must exit in, for example US. Settings → System shows a failure when the proxy exits somewhere else. Needs OUTBOUND_PROXY_URL.' },
  { name: 'DATA_DIR', example: './.data', description: 'Media files (media/), renditions and the dev MariaDB data (mariadb/). Relative paths start at the repository root. On Hostinger: a full path outside the build folder, for example /home/ACCOUNT/domains/YOUR-DOMAIN/cloudy-data.' },
  { name: 'FFMPEG_PATH', example: '', description: 'ffmpeg binary (detected on PATH by npm run setup).' },
  { name: 'FFPROBE_PATH', example: '', description: 'ffprobe binary (detected on PATH by npm run setup).' },
  { name: 'INSTAGRAM_GRAPH_VERSION', example: 'v27.0', description: 'Pinned Meta Graph API version for Instagram (graph.facebook.com, Unified login).' },
  { name: 'LINKEDIN_API_VERSION', example: '202610', description: 'Pinned LinkedIn API version (YYYYMM). LinkedIn retires each version after about a year; raise it before then.' },
  { name: 'ENABLE_SANDBOX', example: '', description: 'The Sandbox: a pretend platform to try Cloudy with. Nothing on it reaches a real platform. Empty: on locally, off on Hostinger. On Hostinger set it for the website and for the cron publisher, or posts to it stay scheduled.' },
  { name: 'ENABLE_GUEST_LOGIN', example: '', description: 'Show "Try it as a guest" on the sign-in page: a demo of 24 hours without an account, on Sandbox channels only (docs/adr/0023-temporary-guests.md). Empty: off. Needs ENABLE_SANDBOX, for the website and for the cron publisher. Switching it off ends every running demo.' },
  { name: 'LOG_LEVEL', example: 'info', description: 'pino level: fatal, error, warn, info, debug, trace or silent.' },
];

/** Renders `.env.example` from CONFIG_VARS. */
export function renderEnvExample(): string {
  const lines = [
    '# CloudClipp configuration. Copy to .env, or run `npm run setup`, which creates .env with generated secrets.',
    '# Generated from apps/server/src/config/schema.ts (npm run setup -- --example). Do not edit by hand.',
    '',
  ];
  for (const v of CONFIG_VARS) {
    lines.push(`# ${v.description}`);
    lines.push(`${v.name}=${v.example}`);
    lines.push('');
  }
  return lines.join('\n');
}
