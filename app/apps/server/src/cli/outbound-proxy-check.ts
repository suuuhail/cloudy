/**
 * The doctor's check of the outbound proxy (docs/adr/0008-outbound-proxy.md; Settings → System and
 * `npm run doctor`): is one set, does it work from this server, which country does it exit in, and
 * does the cron publisher use it too.
 *
 * The proof that it works is a real request: an address service is asked, through the proxy, which
 * address and country the request came from. That is the one thing a platform could see of the
 * poster, so it is the one thing worth showing. The proxy's login is never printed: only host and port.
 */
import { isIP } from 'node:net';
import { z } from 'zod';
import type { DoctorCheck, DoctorStatus } from '@cloudclipp/shared';
import { HttpClient, HttpTransportError } from '../connectors/http';
import { parseProxyUrl } from '../connectors/proxy-url';
import type { Config } from '../config/index';
import { PUBLISHER_HEARTBEAT, readHeartbeat } from '../runtime/heartbeat';

export const OUTBOUND_PROXY_CHECK_ID = 'outbound_proxy';
const LABEL = 'Outbound proxy';

/** Address services asked through the proxy, in this order: each tells the caller its own address. */
const ADDRESS_SERVICES = ['https://ipinfo.io/json', 'https://api.country.is/'] as const;
/** The whole probe, both services together: the doctor answers a web request, which must never stay silent for long (hosting-facts.md, surprise 1). */
const PROBE_MS = 14_000;
const PER_SERVICE_MS = 8_000;

const addressAnswer = z.object({ ip: z.string().optional(), country: z.string().optional(), org: z.string().optional() }).loose();

export interface ProxyExit {
  ip: string | null;
  country: string | null;
  org: string | null;
}

/** What a third party said, cut down to what may be shown: an address, two letters, a short plain name. */
function cleanExit(a: z.infer<typeof addressAnswer>): ProxyExit {
  return {
    ip: a.ip !== undefined && isIP(a.ip) !== 0 ? a.ip : null,
    country: a.country !== undefined && /^[A-Za-z]{2}$/.test(a.country) ? a.country.toUpperCase() : null,
    // Letters, digits and the punctuation of a company name: no markup, no control characters.
    org: a.org !== undefined ? a.org.replace(/[^A-Za-z0-9 .,\-_/()&:+']/g, '').trim().slice(0, 60) || null : null,
  };
}

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
function countryName(code: string): string {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}
const withCode = (code: string) => `${countryName(code)} (${code})`;

type Probe = { kind: 'exit'; exit: ProxyExit } | { kind: 'proxy_failed'; code: string; message: string } | { kind: 'no_answer'; detail: string };

/** Asks the address services, through `http`, where the request comes from. */
export async function probeProxyExit(http: HttpClient): Promise<Probe> {
  const signal = AbortSignal.timeout(PROBE_MS);
  let detail = 'no answer';
  // Did any HTTP answer come back through the proxy? Then the proxy works, whatever the services said.
  let answered = false;
  let fault: { code: string; message: string } | null = null;
  for (const url of ADDRESS_SERVICES) {
    const host = new URL(url).host;
    try {
      // A neutral client name: the address service needs no more than the request itself.
      const res = await http.get(url, { deadlineMs: PER_SERVICE_MS, signal, headers: { 'user-agent': 'proxy-check/1', accept: 'application/json' }, op: 'proxy.check' });
      answered = true;
      if (!res.ok) {
        detail = `${host} answered ${res.status}`;
        continue;
      }
      const parsed = addressAnswer.safeParse(res.json);
      if (!parsed.success) {
        detail = `${host} sent an answer that could not be read`;
        continue;
      }
      return { kind: 'exit', exit: cleanExit(parsed.data) };
    } catch (err) {
      if (err instanceof HttpTransportError) {
        const code = err.code ?? '';
        // The proxy as such (its address, its login, its tunnel): the other service would fare no better.
        if (code.startsWith('EPROXY') && code !== 'EPROXY_REFUSED') return { kind: 'proxy_failed', code, message: err.message };
        // An answer that was too big is still an answer.
        if (code === 'ERESPONSE_TOO_LARGE') answered = true;
        // A destination the proxy would not open, or something that is not an answer (a wrong
        // http:// or https:// in the address ends here): try the other service before judging.
        else fault ??= code.startsWith('EPROXY') ? { code, message: err.message } : { code: 'EPROXY_NO_ANSWER', message: `nothing came back through the proxy (${err.code ?? err.phase})` };
      }
      detail = `${host}: ${err instanceof HttpTransportError ? (err.code ?? err.phase) : 'failed'}`;
    }
  }
  return !answered && fault ? { kind: 'proxy_failed', ...fault } : { kind: 'no_answer', detail };
}

const RANK: Record<DoctorStatus, number> = { pass: 0, warn: 1, fail: 2 };

/** What to try, by what went wrong. */
function proxyHint(code: string): string {
  switch (code) {
    case 'EPROXY_AUTH':
      return 'Check the user name and password in OUTBOUND_PROXY_URL.';
    case 'EPROXY_UNREACHABLE':
      return 'Check the host and port. Some hosting plans block outgoing connections on unusual ports: ask the proxy provider for an address on port 443 or 80.';
    case 'EPROXY_REFUSED':
      return 'The proxy would not open a connection to the address service. Check the provider\'s rules for where the proxy may connect.';
    default:
      return 'Check OUTBOUND_PROXY_URL (http:// or https:// must be what the provider gives you), then the provider\'s status page.';
  }
}

export interface ProxyCheckDeps {
  config: Pick<Config, 'OUTBOUND_PROXY_URL' | 'OUTBOUND_PROXY_COUNTRY' | 'hosted' | 'dataDir'>;
  /** Skip the request (the doctor's offline mode, for tests). */
  offline?: boolean;
  /** Builds the client that makes the request (tests give one with a scripted fetch). */
  makeHttp?: (proxyUrl: string) => HttpClient;
}

export async function outboundProxyCheck(deps: ProxyCheckDeps): Promise<DoctorCheck> {
  const { config } = deps;
  let status: DoctorStatus = 'pass';
  const parts: string[] = [];
  const note = (s: DoctorStatus, text: string) => {
    if (RANK[s] > RANK[status]) status = s;
    parts.push(text);
  };
  // The publisher is a second program with its own settings: on Hostinger it must be told too.
  const publisher = config.hosted ? await readHeartbeat(config.dataDir, PUBLISHER_HEARTBEAT) : null;

  const url = config.OUTBOUND_PROXY_URL;
  if (url === undefined) {
    note('pass', "Not set: requests to YouTube, Instagram and LinkedIn leave from this server's own address.");
    if (publisher?.egress === 'proxy') {
      note('warn', 'The publisher (cron) sends through a proxy but the website does not: set OUTBOUND_PROXY_URL in hPanel as well.');
    }
    return { id: OUTBOUND_PROXY_CHECK_ID, label: LABEL, status, detail: parts.join(' ') };
  }

  const label = parseProxyUrl(url).label;
  if (deps.offline) {
    note('pass', `Set (${label}). Not tested: offline.`);
  } else {
    const http = deps.makeHttp ? deps.makeHttp(url) : new HttpClient({ proxyUrl: url });
    let probe: Probe;
    try {
      probe = await probeProxyExit(http);
    } finally {
      await http.close().catch(() => undefined);
    }
    const expected = config.OUTBOUND_PROXY_COUNTRY;
    if (probe.kind === 'proxy_failed') {
      note('fail', `The proxy at ${label} cannot be used: ${probe.message}. ${proxyHint(probe.code)} Posts wait and retry until it works; they are never sent from this server's own address.`);
    } else if (probe.kind === 'no_answer') {
      note('warn', `The proxy at ${label} answered, but the address services did not say where it exits (${probe.detail}).`);
    } else {
      const { ip, country, org } = probe.exit;
      const where = country ? withCode(country) : 'an unknown country';
      note('pass', `Working through ${label}. Requests leave from ${ip ?? 'an unknown address'} in ${where}${org ? `, ${org}` : ''}.`);
      if (expected !== undefined) {
        if (country === null) note('warn', `OUTBOUND_PROXY_COUNTRY=${expected} could not be checked: the address services did not say which country.`);
        else if (country !== expected) note('fail', `It must exit in ${withCode(expected)}, not ${withCode(country)}: posts would leave from the wrong country.`);
        else note('pass', 'That is the country OUTBOUND_PROXY_COUNTRY asks for.');
      }
    }
  }

  if (config.hosted) {
    if (publisher === null) note('warn', 'The publisher (cron) has not run yet, so its use of the proxy is not confirmed.');
    else if (publisher.egress === 'direct') {
      note('fail', "The publisher (cron) is NOT using the proxy: posts would leave from this server's own address. Set OUTBOUND_PROXY_URL where the cron job reads its settings (the file named in its command), then check again after its next run.");
    } else if (publisher.egress === null) note('warn', "The publisher's last run did not say whether it uses the proxy (it may predate this setting). Check again after its next run.");
    else note('pass', 'The publisher (cron) uses it too.');
  }
  return { id: OUTBOUND_PROXY_CHECK_ID, label: LABEL, status, detail: parts.join(' ') };
}
