/**
 * Cloudy hosting test app: the web process.
 *
 * Deployed to cloudy.vernatix.com for a few days to answer the open questions in
 * docs/PLAN.md §2 on the real Hostinger plan. It is not Cloudy; Phase 1 replaces it.
 *
 * Public routes:  /  /healthz  /robots.txt  /spike (the page, which holds no secrets)
 * Key-protected:  /spike/api/*   (Authorization: Bearer <SPIKE_KEY>)
 *
 * It also keeps a small log of its own starts and stops in the data folder, which is how we
 * learn when Hostinger stops an idle app and how long a cold start takes.
 */
import { createAdaptorServer } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { databaseCheck, dropSpikeTables } from './checks/database';
import { cronLongHistory, cronTickHistory, webHistory } from './checks/history';
import { ffmpegCheck, imageCheck } from './checks/media';
import { mailCheck, networkCheck } from './checks/network';
import { systemCheck } from './checks/system';
import { requireKey, spikeKeyProblem, type SpikeEnv } from './lib/auth';
import { appendJsonl, buildId, candidateDataDirs, nowIso, readJson, removeFile, sleep, writeJson, type Json } from './lib/data';
import { HOME_HTML, SPIKE_CSS, SPIKE_HTML, SPIKE_JS } from './page';

const MB = 1024 * 1024;
const MAX_SINK_BYTES = 2048 * MB;
const ALIVE_FILE = 'web-alive.json';
const ALIVE_EVERY_MS = 10_000;

const web = { bootedAt: nowIso(), requests: 0, lastRequestAt: null as string | null };

function intParam(value: string | undefined, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/**
 * Who opens connections to this process. On Hostinger that should only be its proxy, on this
 * same machine. Any other address means the app's port can be reached from outside, around HTTPS.
 * Kept in memory only, capped, and shown only behind the key.
 */
const MAX_PEERS = 20;
const peers = new Map<string, number>();

function notePeer(address: string | undefined): void {
  const peer = address ?? 'no address (a socket file)';
  const seen = peers.get(peer);
  if (seen !== undefined) peers.set(peer, seen + 1);
  else if (peers.size < MAX_PEERS) peers.set(peer, 1);
}

function isLoopback(address: string): boolean {
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.') || address.startsWith('no address');
}

/**
 * How the proxy passes on the visitor's address. Cloudy's sign-in limit counts attempts per
 * visitor, so it has to know which header to trust, and a header the visitor can set themselves
 * must not be it. Only the shape is kept: header names, and how many addresses X-Forwarded-For
 * held. No visitor address is stored.
 *
 * Recorded only for requests that carry the key. A stranger could otherwise send made-up headers
 * to a public page and make them look like the proxy's.
 */
const forwarded = { headerNames: new Set<string>(), addressesInForwardedFor: { none: 0, one: 0, several: 0 } };
const PROXY_HEADER = /^(x-forwarded-|x-real-ip$|forwarded$|via$|true-client-ip$|x-client-ip$|cf-|cdn-|x-hcdn-|x-litespeed-)/;
/** A documentation-only address (RFC 5737) the probe sends as if it were the visitor's. */
const CANARY_ADDRESS = '203.0.113.7';

function noteForwarding(headers: Headers): void {
  for (const name of headers.keys()) if (PROXY_HEADER.test(name) && forwarded.headerNames.size < 40) forwarded.headerNames.add(name);
  const count = forwardedChain(headers).length;
  forwarded.addressesInForwardedFor[count === 0 ? 'none' : count === 1 ? 'one' : 'several']++;
}

function forwardedChain(headers: Headers): string[] {
  return (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * What became of the made-up address the probe sent in X-Forwarded-For and X-Real-IP. It says
 * whether a visitor can choose what the app sees in those headers. Reports positions only.
 */
function canaryReport(headers: Headers): Json {
  const chain = forwardedChain(headers);
  const at = chain.indexOf(CANARY_ADDRESS);
  const where = chain.length === 0 ? 'header absent' : at < 0 ? 'removed by the proxy' : chain.length === 1 ? 'passed through unchanged' : at === 0 ? 'kept first, proxy appended' : 'kept, not first';
  const single = (name: string): string => {
    const value = headers.get(name);
    return value === null ? 'absent' : value.trim() === CANARY_ADDRESS ? 'passed through unchanged' : 'set by the proxy';
  };
  return { addressesInForwardedFor: chain.length, canaryInForwardedFor: where, xRealIp: single('x-real-ip'), trueClientIp: single('true-client-ip') };
}

/** Lets one run of a heavy check in at a time, so two clicks cannot double the load on a shared plan. */
const running = new Set<string>();
async function oneAtATime(name: string, run: () => Promise<Json>): Promise<{ status: 200 | 429; body: Json }> {
  if (running.has(name)) return { status: 429, body: { error: 'busy', message: `The ${name} check is already running. Wait for it to finish.` } };
  running.add(name);
  try {
    return { status: 200, body: await run() };
  } finally {
    running.delete(name);
  }
}

function proxyInfo(): Json {
  return {
    peers: Object.fromEntries(peers),
    onlyThisMachine: [...peers.keys()].every(isLoopback),
    note: 'onlyThisMachine true: the proxy is local, so Cloudy can listen on 127.0.0.1 alone (set HOST). False: something reached the port directly.',
    forwardingHeaders: [...forwarded.headerNames].sort(),
    addressesInForwardedFor: forwarded.addressesInForwardedFor,
  };
}

const app = new Hono<SpikeEnv>();

app.use('*', async (c, next) => {
  web.requests++;
  web.lastRequestAt = nowIso();
  try {
    notePeer(getConnInfo(c).remote.address);
  } catch {
    // No socket behind this request (a test calling the app directly).
  }
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex');
  c.header('Cache-Control', 'no-store');
  c.header('X-Frame-Options', 'DENY');
  c.header('Cross-Origin-Opener-Policy', 'same-origin');
  c.header('Cross-Origin-Resource-Policy', 'same-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  // One day only: long enough to matter, short enough to undo while this is a test site.
  c.header('Strict-Transport-Security', 'max-age=86400');
  c.header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
});

app.onError((err, c) => {
  console.error(JSON.stringify({ level: 'error', path: c.req.path, message: err.message }));
  // The reason is for a caller who has shown the key. Anyone else learns only that it failed.
  return c.json(c.get('keyOk') === true ? { error: 'internal', message: err.message } : { error: 'internal' }, 500);
});

// --- public -------------------------------------------------------------------------------

app.get('/', (c) => c.html(HOME_HTML));
app.get('/healthz', (c) => c.text('ok'));
app.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /\n'));
app.get('/spike', (c) => c.html(SPIKE_HTML));
app.get('/spike/app.css', (c) => c.body(SPIKE_CSS, 200, { 'Content-Type': 'text/css; charset=utf-8' }));
app.get('/spike/app.js', (c) => c.body(SPIKE_JS, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }));

// --- key-protected ------------------------------------------------------------------------

app.use('/spike/api/*', requireKey);
app.use('/spike/api/*', async (c, next) => {
  // Not the canary request: it carries made-up proxy headers on purpose.
  if (c.req.path !== '/spike/api/canary') noteForwarding(c.req.raw.headers);
  await next();
});

app.get('/spike/api/canary', (c) => c.json(canaryReport(c.req.raw.headers)));

app.get('/spike/api/ping', (c) =>
  c.json({ now: nowIso(), pid: process.pid, buildId, bootedAt: web.bootedAt, uptimeSeconds: Math.round(process.uptime()), requests: web.requests }),
);

app.get('/spike/api/report', async (c) =>
  c.json({
    generatedAt: nowIso(),
    web: { pid: process.pid, bootedAt: web.bootedAt, requests: web.requests, proxy: proxyInfo(), history: await webHistory() },
    cronTick: await cronTickHistory(),
    cronLong: await cronLongHistory(),
    system: await systemCheck(listenInfo),
  }),
);

app.get('/spike/api/db', async (c) => {
  const r = await oneAtATime('database', databaseCheck);
  return c.json(r.body, r.status);
});
app.get('/spike/api/images', async (c) => {
  const r = await oneAtATime('images', imageCheck);
  return c.json(r.body, r.status);
});
app.get('/spike/api/ffmpeg', async (c) => {
  const r = await oneAtATime('video', () => ffmpegCheck(c.req.query('bench') === '1'));
  return c.json(r.body, r.status);
});
app.get('/spike/api/network', async (c) => {
  const r = await oneAtATime('network', networkCheck);
  return c.json(r.body, r.status);
});
app.get('/spike/api/mail', async (c) => {
  const r = await oneAtATime('mail', () => mailCheck(false));
  return c.json(r.body, r.status);
});

/** At most three test emails per start of the app, at least 30 s apart: the mailbox is the owner's. */
const MAX_TEST_MAILS = 3;
const MAIL_GAP_MS = 30_000;
const mail = { sent: 0, lastAt: 0 };
app.post('/spike/api/mail/send', async (c) => {
  if (mail.sent >= MAX_TEST_MAILS || Date.now() - mail.lastAt < MAIL_GAP_MS) {
    return c.json({ error: 'mail_limit', message: `At most ${MAX_TEST_MAILS} test emails per start of the app, 30 s apart.` }, 429);
  }
  mail.sent++;
  mail.lastAt = Date.now();
  const r = await oneAtATime('mail', () => mailCheck(true));
  return c.json(r.body, r.status);
});


/** Upload test: counts the bytes of the request body without keeping them. */
app.post('/spike/api/sink', async (c) => {
  const started = Date.now();
  const declared = c.req.header('content-length') ?? null;
  let bytes = 0;
  let firstByteMs: number | null = null;
  try {
    const reader = c.req.raw.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstByteMs === null) firstByteMs = Date.now() - started;
        bytes += value.byteLength;
        if (bytes > MAX_SINK_BYTES) return c.json({ error: 'too_large', bytes }, 413);
      }
    }
  } catch (err) {
    // The proxy or the client cut the upload: note how far it got, for the report.
    const message = err instanceof Error ? err.message : String(err);
    appendJsonl('requests.jsonl', { event: 'sink_cut', at: nowIso(), declared, bytes, afterMs: Date.now() - started, message });
    return c.json({ error: 'body_cut', bytes, message }, 400);
  }
  return c.json({
    bytes,
    declared,
    complete: declared === null || Number(declared) === bytes,
    ms: Date.now() - started,
    firstByteMs,
    transferEncoding: c.req.header('transfer-encoding') ?? null,
    // Names only: the values include the caller's IP address.
    requestHeaderNames: [...c.req.raw.headers.keys()].sort(),
  });
});

/** Download test: streams `mb` megabytes of incompressible bytes. Honours a single Range. */
app.get('/spike/api/blob', (c) => {
  const total = intParam(c.req.query('mb'), 1, 1024, 16) * MB;
  let start = 0;
  let end = total - 1;
  let status: 200 | 206 = 200;
  const range = /^bytes=(\d+)-(\d*)$/.exec(c.req.header('range') ?? '');
  if (range) {
    start = Number(range[1]);
    end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
    if (start > end) return c.body(null, 416, { 'Content-Range': `bytes */${total}` });
    status = 206;
  }
  const chunk = randomBytes(64 * 1024);
  let position = start;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const remaining = end + 1 - position;
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const piece = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
      controller.enqueue(piece);
      position += piece.length;
    },
  });
  return new Response(stream, {
    status,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
    },
  });
});

/**
 * Timeout test. Hostinger says a request is stopped after 120 s.
 *   mode=stream  sends a line every second, so we see whether a steady stream is also cut;
 *   mode=silent  sends nothing until the end, like a slow API call.
 * The server notes how each one ended, because the client may only see a dropped connection.
 */
app.get('/spike/api/slow', async (c) => {
  const seconds = intParam(c.req.query('seconds'), 1, 600, 150);
  const mode = c.req.query('mode') === 'silent' ? 'silent' : 'stream';
  const started = Date.now();
  const record = (how: string): void => {
    appendJsonl('requests.jsonl', { event: 'slow', at: nowIso(), mode, plannedSeconds: seconds, endedAfterSeconds: Math.round((Date.now() - started) / 100) / 10, how });
  };

  if (mode === 'silent') {
    let aborted = false;
    c.req.raw.signal.addEventListener('abort', () => {
      aborted = true;
      record('connection closed before the response');
    });
    await sleep(seconds * 1000);
    if (!aborted) record('completed');
    return c.json({ waitedSeconds: seconds });
  }

  const encoder = new TextEncoder();
  let timer: NodeJS.Timeout | undefined;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('0\n'));
      timer = setInterval(() => {
        sent++;
        if (sent >= seconds) {
          clearInterval(timer);
          controller.enqueue(encoder.encode(`done ${sent}\n`));
          controller.close();
          record('completed');
        } else {
          controller.enqueue(encoder.encode(`${sent}\n`));
        }
      }, 1000);
    },
    cancel() {
      clearInterval(timer);
      record('connection closed mid-stream');
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Accel-Buffering': 'no' } });
});

/** Removes what the test app created: its database tables and its files in the data folders. */
app.post('/spike/api/cleanup', async (c) => {
  const files = ['spike-marker.json', 'boots.jsonl', 'cron-runs.jsonl', 'cron-long.jsonl', 'requests.jsonl', ALIVE_FILE];
  const removed: Json = {};
  for (const dir of candidateDataDirs()) removed[dir.path] = files.filter((file) => removeFile(dir.path, file));
  return c.json({ database: await dropSpikeTables(), files: removed, note: 'The empty cloudy-data folders are left in place. Delete the cron jobs in hPanel.' });
});

app.notFound((c) => c.json({ error: 'not_found' }, 404));

// --- start --------------------------------------------------------------------------------

/** Notes this start, and what we know about the process that ran before it. */
function recordBoot(): void {
  const previous = readJson(ALIVE_FILE);
  if (previous) appendJsonl('boots.jsonl', { event: 'previous', ...previous });
  appendJsonl('boots.jsonl', { event: 'boot', at: web.bootedAt, pid: process.pid, buildId, node: process.version });
}

function writeAlive(): void {
  writeJson(ALIVE_FILE, { pid: process.pid, buildId, bootedAt: web.bootedAt, lastRequestAt: web.lastRequestAt, lastAliveAt: nowIso(), requests: web.requests });
}

// Hostinger assigns PORT. A non-numeric value would be a socket path, which Node can also listen on.
const rawPort = process.env.PORT?.trim();
const host = process.env.HOST?.trim();
const listenInfo: Json = { port: rawPort ?? '3000 (PORT not set)', host: host ?? 'all interfaces (HOST not set)' };

const server = createAdaptorServer({ fetch: app.fetch });
// A proxy keeps connections open and reuses them. Node closes an idle one after 5 s by default,
// and a proxy that picks a connection Node has just closed answers 502. Outlast the proxy instead.
if ('keepAliveTimeout' in server) {
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
}
server.on('error', (err) => {
  console.error(JSON.stringify({ level: 'fatal', message: `cannot listen: ${err.message}` }));
  process.exit(1);
});
const onListening = (): void => {
  recordBoot();
  writeAlive();
  setInterval(writeAlive, ALIVE_EVERY_MS).unref();
  const keyProblem = spikeKeyProblem();
  console.log(JSON.stringify({ level: 'info', message: 'cloudy hosting test listening', ...listenInfo, buildId, pid: process.pid, ...(keyProblem ? { warning: keyProblem } : {}) }));
};
if (rawPort && !/^\d+$/.test(rawPort)) server.listen(rawPort, onListening);
else if (host) server.listen(Number(rawPort ?? 3000), host, onListening);
else server.listen(Number(rawPort ?? 3000), onListening);

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(signal, () => {
    appendJsonl('boots.jsonl', { event: 'signal', at: nowIso(), pid: process.pid, signal });
    writeAlive();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
