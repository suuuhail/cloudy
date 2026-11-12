/**
 * Network and mail checks: can the server reach the platforms Cloudy publishes to, and can it
 * send mail through a Hostinger mailbox? (Port 25 is closed on Hostinger; 465 and 587 should work.)
 */
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { errorMessage, type Json } from '../lib/data';

const HTTPS_TARGETS = [
  { name: 'youtube_api', url: 'https://www.googleapis.com/discovery/v1/apis/youtube/v3/rest?fields=name,version' },
  { name: 'google_oauth', url: 'https://oauth2.googleapis.com/tokeninfo' },
  { name: 'instagram_graph', url: 'https://graph.instagram.com/' },
  { name: 'linkedin_api', url: 'https://api.linkedin.com/v2/userinfo' },
  { name: 'linkedin_sign_in', url: 'https://www.linkedin.com/oauth/v2/accessToken' },
  { name: 'dead_man_switch', url: 'https://hc-ping.com/' },
];

async function httpsReach(url: string): Promise<Json> {
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
    await res.arrayBuffer();
    // Any HTTP answer, even an error status, means the server can reach that host.
    return { reachable: true, status: res.status, ms: Date.now() - started };
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause;
    return { reachable: false, ms: Date.now() - started, error: cause?.code ?? errorMessage(err) };
  }
}

function tcpReach(host: string, port: number): Promise<Json> {
  const started = Date.now();
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 8000 });
    const done = (result: Json): void => {
      socket.destroy();
      resolve({ ...result, ms: Date.now() - started });
    };
    socket.once('connect', () => done({ open: true }));
    socket.once('timeout', () => done({ open: false, error: 'timeout' }));
    socket.once('error', (err) => done({ open: false, error: (err as NodeJS.ErrnoException).code ?? err.message }));
  });
}

export async function networkCheck(): Promise<Json> {
  const https = Object.fromEntries(await Promise.all(HTTPS_TARGETS.map(async (t) => [t.name, await httpsReach(t.url)] as const)));
  const smtpHost = process.env.SMTP_HOST?.trim() || 'smtp.hostinger.com';
  let dns: unknown;
  try {
    dns = (await lookup(smtpHost, { all: true })).map((a) => `IPv${a.family}`);
  } catch (err) {
    dns = { error: errorMessage(err) };
  }
  const tcp = {
    [`${smtpHost}:465`]: await tcpReach(smtpHost, 465),
    [`${smtpHost}:587`]: await tcpReach(smtpHost, 587),
  };
  const ok = Object.values(https).every((r) => r.reachable === true);
  return { ok, https, smtpDns: dns, tcp };
}

/** Signs in to the mailbox without sending anything. With `send`, also sends one test email to SMTP_TEST_TO. */
export async function mailCheck(send: boolean): Promise<Json> {
  const env = process.env;
  const host = env.SMTP_HOST?.trim() || 'smtp.hostinger.com';
  const port = Number(env.SMTP_PORT) || 465;
  if (!env.SMTP_USER || !env.SMTP_PASS) {
    return { configured: false, hint: 'Optional. Set SMTP_USER and SMTP_PASS (a Hostinger mailbox) to test sending mail.' };
  }
  let createTransport: (typeof import('nodemailer'))['createTransport'];
  try {
    const mod = (await import('nodemailer')) as typeof import('nodemailer') & { default?: typeof import('nodemailer') };
    createTransport = (typeof mod.createTransport === 'function' ? mod : (mod.default ?? mod)).createTransport;
  } catch (err) {
    return { configured: true, ok: false, loadError: errorMessage(err).split('\n')[0] };
  }
  const transport = createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  const started = Date.now();
  try {
    await transport.verify();
    const result: Json = { configured: true, ok: true, host, port, signInMs: Date.now() - started };
    if (send) {
      if (!env.SMTP_TEST_TO) return { ...result, sent: false, hint: 'Set SMTP_TEST_TO to choose where the test email goes.' };
      const info = await transport.sendMail({
        from: env.SMTP_USER,
        to: env.SMTP_TEST_TO,
        subject: 'Cloudy hosting test',
        text: `This is a test email from the Cloudy hosting test app, sent ${new Date().toISOString()}.`,
      });
      result.sent = true;
      result.accepted = info.accepted.length;
      result.rejected = info.rejected.length;
    }
    return result;
  } catch (err) {
    const e = err as { code?: string; responseCode?: number };
    return { configured: true, ok: false, host, port, error: errorMessage(err), code: e.code, responseCode: e.responseCode };
  } finally {
    transport.close();
  }
}
