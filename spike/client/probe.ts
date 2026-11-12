/**
 * Probe: runs every check against a deployed test app from this PC and saves the results.
 *
 *   npm run probe -- https://cloudy.vernatix.com            full run (about 4 minutes)
 *   npm run probe -- https://cloudy.vernatix.com --quick    skips the big transfers and the timeout tests
 *
 * The access key is read from SPIKE_KEY (npm run probe loads .env). It is sent only in the
 * Authorization header and is never printed or saved.
 *
 * Besides calling the server's own checks, this measures what only an outside caller can see:
 * the first-request delay (cold start), how big an upload the proxy accepts, how fast a large
 * file downloads, whether Range requests pass through, and when a long request is cut.
 * It also makes two security checks as a stranger would, without the key: whether any project
 * file is served directly, and whether the app's port answers from the internet around HTTPS.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

type Json = Record<string, unknown>;

const MB = 1024 * 1024;
const args = process.argv.slice(2);
const baseArg = args.find((a) => !a.startsWith('--'));
const quick = args.includes('--quick');
const key = process.env.SPIKE_KEY ?? '';

if (!baseArg || !key) {
  console.error('Usage: npm run probe -- <https://site> [--quick]\nSPIKE_KEY must be set (it is read from .env).');
  process.exit(2);
}
const base = new URL(baseArg);
if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
  console.error('Refusing to send the access key over plain http to a remote host. Use https://');
  process.exit(2);
}
const auth = { Authorization: `Bearer ${key}` };

function api(route: string): string {
  return new URL(`/spike/api/${route}`, base).toString();
}

function errorText(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
}

async function getJson(route: string, timeoutMs = 180_000): Promise<Json> {
  const started = Date.now();
  try {
    const res = await fetch(api(route), { headers: auth, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text.slice(0, 500);
    }
    return { status: res.status, ms: Date.now() - started, body };
  } catch (err) {
    return { failed: errorText(err), ms: Date.now() - started };
  }
}

/** Uploads `sizeMb` of zeros with a Content-Length header, the way a browser sends a file chunk. */
function upload(sizeMb: number): Promise<Json> {
  const url = new URL(api('sink'));
  const total = sizeMb * MB;
  const chunk = Buffer.alloc(MB);
  const started = Date.now();
  return new Promise((resolve) => {
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream', 'Content-Length': String(total) } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text += d));
        res.on('end', () => {
          let body: unknown = text.slice(0, 300);
          try {
            body = JSON.parse(text);
          } catch {
            // Not JSON: an error page from the proxy. Keep the first 300 characters.
          }
          const seconds = (Date.now() - started) / 1000;
          resolve({ sizeMb, status: res.statusCode, seconds: Math.round(seconds * 10) / 10, mbPerSecond: Math.round((sizeMb / seconds) * 10) / 10, body });
        });
      },
    );
    request.setTimeout(300_000, () => request.destroy(new Error('no activity for 300 s')));
    request.on('error', (err) => resolve({ sizeMb, failed: errorText(err), afterSeconds: Math.round((Date.now() - started) / 100) / 10 }));
    let sent = 0;
    const pump = (): void => {
      while (sent < total) {
        const piece = total - sent >= chunk.length ? chunk : chunk.subarray(0, total - sent);
        sent += piece.length;
        if (!request.write(piece)) {
          request.once('drain', pump);
          return;
        }
      }
      request.end();
    };
    pump();
  });
}

async function download(sizeMb: number): Promise<Json> {
  const started = Date.now();
  let bytes = 0;
  let firstByteMs: number | null = null;
  try {
    const res = await fetch(api(`blob?mb=${sizeMb}`), { headers: auth, signal: AbortSignal.timeout(400_000) });
    if (!res.body) return { sizeMb, status: res.status, failed: 'no body' };
    for await (const piece of res.body) {
      if (firstByteMs === null) firstByteMs = Date.now() - started;
      bytes += (piece as Uint8Array).byteLength;
    }
    const seconds = (Date.now() - started) / 1000;
    return { sizeMb, status: res.status, complete: bytes === sizeMb * MB, receivedMb: Math.round(bytes / MB), seconds: Math.round(seconds * 10) / 10, mbPerSecond: Math.round((bytes / MB / seconds) * 10) / 10, firstByteMs };
  } catch (err) {
    return { sizeMb, failed: errorText(err), receivedMb: Math.round(bytes / MB), afterSeconds: Math.round((Date.now() - started) / 100) / 10 };
  }
}

async function rangeRequest(): Promise<Json> {
  try {
    const res = await fetch(api('blob?mb=4'), { headers: { ...auth, Range: `bytes=${MB}-${2 * MB - 1}` }, signal: AbortSignal.timeout(60_000) });
    const bytes = (await res.arrayBuffer()).byteLength;
    return { status: res.status, bytes, contentRange: res.headers.get('content-range'), passedThrough: res.status === 206 && bytes === MB };
  } catch (err) {
    return { failed: errorText(err) };
  }
}

/**
 * Security check 1: does Hostinger hand out the project's files to anyone who asks for them by
 * name, without going through the app? Sends no key. Response bodies are never kept or printed,
 * because a served `.env` would be full of secrets.
 */
async function exposure(): Promise<Json> {
  const paths = [
    '/.env', '/hbuilds/config/.env', '/package.json', '/package-lock.json', '/build.mjs', '/dist/build-info.json',
    '/dist/server.js', '/spike/src/server.ts', '/node_modules/hono/package.json', '/.git/config',
  ];
  const checks: Json[] = [];
  for (const p of paths) {
    try {
      const res = await fetch(new URL(p, base), { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      checks.push({
        path: p,
        status: res.status,
        // The app's own "not found" answer: the request reached Node, which serves no files.
        answeredByApp: res.status === 404 && text.trim() === '{"error":"not_found"}',
        bytes: text.length,
        contentType: res.headers.get('content-type'),
      });
    } catch (err) {
      checks.push({ path: p, failed: errorText(err) });
    }
  }
  const served = checks.filter((c) => c.status === 200).map((c) => String(c.path));
  return { ok: served.length === 0, served, checks };
}

/**
 * Security check 3: can a visitor choose the address the app sees for them? Sends a made-up,
 * documentation-only address in the headers a proxy normally sets, and asks the app what arrived.
 */
function visitorAddressHeaders(): Promise<Json> {
  const made = '203.0.113.7';
  return fetch(api('canary'), { headers: { ...auth, 'X-Forwarded-For': made, 'X-Real-IP': made, 'True-Client-IP': made }, signal: AbortSignal.timeout(30_000) })
    .then(async (res) => ({ status: res.status, body: (await res.json()) as unknown }))
    .catch((err: unknown) => ({ failed: errorText(err) }));
}

/**
 * Security check 2: can the app's own port be reached from the internet, around the HTTPS proxy?
 * Uses plain http on purpose and sends no key. "Not reachable" is the good answer.
 */
function directPort(port: unknown): Promise<Json> {
  const n = typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : null;
  if (n === null) return Promise.resolve({ tested: false, reason: `the app does not listen on a numbered port (${String(port)})` });
  // A local run already talks to the app's port, with no proxy in between: nothing to test.
  if (base.protocol === 'http:') return Promise.resolve({ tested: false, reason: 'this run talks to the app directly, with no proxy in front' });
  return new Promise((resolve) => {
    const request = http.get({ host: base.hostname, port: n, path: '/healthz', timeout: 8000 }, (res) => {
      res.resume();
      resolve({ tested: true, port: n, reachable: true, status: res.statusCode });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', (err) => resolve({ tested: true, port: n, reachable: false, how: errorText(err) }));
  });
}

/** Reads a slow response and reports when it really ended. */
async function slow(mode: 'stream' | 'silent', seconds: number): Promise<Json> {
  const started = Date.now();
  const elapsed = (): number => Math.round((Date.now() - started) / 100) / 10;
  let firstChunkSeconds: number | null = null;
  let chunks = 0;
  let last = '';
  try {
    const res = await fetch(api(`slow?seconds=${seconds}&mode=${mode}`), { headers: auth, signal: AbortSignal.timeout((seconds + 60) * 1000) });
    if (!res.body) return { mode, plannedSeconds: seconds, status: res.status, failed: 'no body' };
    const decoder = new TextDecoder();
    for await (const piece of res.body) {
      if (firstChunkSeconds === null) firstChunkSeconds = elapsed();
      chunks++;
      last = decoder.decode(piece as Uint8Array).trim().split('\n').pop() ?? '';
    }
    const completed = mode === 'silent' ? res.status === 200 : last.startsWith('done');
    return { mode, plannedSeconds: seconds, status: res.status, completed, endedAfterSeconds: elapsed(), firstChunkSeconds, chunks, ...(mode === 'stream' ? { arrivedGradually: chunks > seconds / 2 } : {}) };
  } catch (err) {
    return { mode, plannedSeconds: seconds, completed: false, cutAfterSeconds: elapsed(), failed: errorText(err), firstChunkSeconds, chunks };
  }
}

function say(line: string): void {
  console.log(line);
}

function bodyOf(result: Json): Json {
  return typeof result.body === 'object' && result.body !== null ? (result.body as Json) : {};
}

async function main(): Promise<void> {
  const results: Json = { target: base.origin, startedAt: new Date().toISOString(), quick };
  say(`Probing ${base.origin}${quick ? ' (quick)' : ''}`);

  // 1. First contact. If the app was asleep, the first request shows the cold-start delay.
  const pings: Json[] = [];
  for (let i = 0; i < 3; i++) pings.push(await getJson('ping', 60_000));
  results.ping = pings;
  const first = pings[0] ?? {};
  if (first.status !== 200) {
    say(`  ping failed: ${JSON.stringify(first).slice(0, 300)}`);
    say(first.status === 401 ? '  The access key was refused. Is SPIKE_KEY the same here and in hPanel?' : '  Is the app deployed and running?');
    process.exitCode = 1;
  } else {
    const uptime = Number(bodyOf(first).uptimeSeconds);
    say(`  ping: ${pings.map((p) => `${String(p.ms)} ms`).join(', ')} (app up for ${uptime} s${uptime < 15 ? ', so the first request was a cold start' : ''})`);

    // 2. The server's own checks.
    for (const [name, route] of [['report', 'report'], ['database', 'db'], ['images', 'images'], ['ffmpeg', 'ffmpeg?bench=1'], ['network', 'network'], ['mail', 'mail']] as const) {
      const r = await getJson(route);
      results[name] = r;
      const body = bodyOf(r);
      const verdict = body.configured === false ? 'not configured' : body.ok === true ? 'ok' : body.ok === false ? 'PROBLEM' : `HTTP ${String(r.status ?? r.failed)}`;
      say(`  ${name}: ${verdict} (${String(r.ms)} ms)`);
    }

    // 3. Security: what a stranger on the internet can reach.
    const exposed = await exposure();
    results.exposure = exposed;
    say(`  project files served to strangers: ${exposed.ok === true ? 'none (good)' : `PROBLEM: ${(exposed.served as string[]).join(', ')}`}`);
    const system = bodyOf(results.report as Json).system as Json | undefined;
    const direct = await directPort((system?.listen as Json | undefined)?.port);
    results.directPort = direct;
    say(`  app port from the internet: ${direct.tested !== true ? `not tested: ${String(direct.reason)}` : direct.reachable === true ? `PROBLEM: port ${String(direct.port)} answers without HTTPS` : 'closed (good)'}`);
    const proxy = (bodyOf(results.report as Json).web as Json | undefined)?.proxy as Json | undefined;
    if (proxy) say(`  connections come only from the server's own proxy: ${proxy.onlyThisMachine === true ? 'yes' : 'NO, see web.proxy.peers in the report'}`);
    const canary = await visitorAddressHeaders();
    results.visitorAddressHeaders = canary;
    say(`  a made-up visitor address in X-Forwarded-For: ${String(bodyOf(canary).canaryInForwardedFor ?? canary.failed ?? 'unknown')}; in X-Real-IP: ${String(bodyOf(canary).xRealIp ?? 'unknown')}`);

    // 4. What only an outside caller can measure.
    results.range = await rangeRequest();
    say(`  range request: ${results.range && (results.range as Json).passedThrough ? 'passes through' : 'NOT honoured'}`);

    const uploads: Json[] = [];
    for (const size of quick ? [1, 8, 32] : [1, 8, 32, 64, 128, 256]) {
      const r = await upload(size);
      uploads.push(r);
      const ok = r.status === 200 && bodyOf(r).bytes === size * MB;
      say(`  upload ${size} MB: ${ok ? `ok in ${String(r.seconds)} s (${String(r.mbPerSecond)} MB/s)` : `FAILED ${JSON.stringify(r).slice(0, 200)}`}`);
      if (!ok) break;
    }
    results.uploads = uploads;

    const dl = await download(quick ? 32 : 300);
    results.download = dl;
    say(`  download ${String(dl.sizeMb)} MB: ${dl.complete === true ? `ok in ${String(dl.seconds)} s (${String(dl.mbPerSecond)} MB/s)` : `FAILED ${JSON.stringify(dl).slice(0, 200)}`}`);

    if (!quick) {
      say('  timeout tests: three requests of 100 to 150 s, running together ...');
      const [stream150, silent100, silent130] = await Promise.all([slow('stream', 150), slow('silent', 100), slow('silent', 130)]);
      results.slow = { stream150, silent100, silent130 };
      for (const r of [stream150, silent100, silent130]) {
        say(`    ${String(r.mode)} ${String(r.plannedSeconds)} s: ${r.completed === true ? 'completed' : `cut after ${String(r.cutAfterSeconds ?? r.endedAfterSeconds)} s`}`);
      }
      // The report again, now including how the server saw those requests end.
      results.reportAfter = await getJson('report');
    }
  }

  results.finishedAt = new Date().toISOString();
  const dir = path.resolve('spike', 'results');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${base.hostname}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify(results, null, 2));
  say(`Saved: ${path.relative(process.cwd(), file)}`);
}

await main();
