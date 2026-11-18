/**
 * The doctor's check of the outbound proxy (cli/outbound-proxy-check.ts; docs/adr/0008-outbound-proxy.md)
 * and the publisher heartbeat it reads. The address services are answered by a scripted fetch: no
 * network, and no proxy is needed (the proxy's own behaviour is test/unit/http-proxy.test.ts).
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpClient, HttpTransportError, type FetchInit, type FetchLike } from '../../src/connectors/http';
import { outboundProxyCheck, type ProxyCheckDeps } from '../../src/cli/outbound-proxy-check';
import { PUBLISHER_HEARTBEAT, readHeartbeat, writeHeartbeat } from '../../src/runtime/heartbeat';

const PASSWORD = 'S3cretPw-42';
const PROXY = `http://cloudy:${PASSWORD}@us.proxy.test:8080`;

type Step = Response | Error;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/**
 * A GET is tried up to three times (HttpClient), so a service that keeps failing needs three
 * answers of the same kind. `make` builds a fresh one each time: a response body is read only once.
 */
const three = (make: () => Step): Step[] => [make(), make(), make()];

/** A client whose requests are answered in turn; `asked` lists the addresses it was asked for. */
function scripted(steps: Step[]) {
  const asked: string[] = [];
  const fetch: FetchLike = async (url: string, _init: FetchInit) => {
    asked.push(url);
    const step = steps.shift();
    if (!step) throw new Error('no more scripted answers');
    if (step instanceof Error) throw step;
    return step;
  };
  return { asked, makeHttp: (proxyUrl: string) => new HttpClient({ proxyUrl, fetch, sleep: async () => undefined }) };
}

const config = (over: Partial<ProxyCheckDeps['config']> = {}): ProxyCheckDeps['config'] => ({
  OUTBOUND_PROXY_URL: PROXY,
  OUTBOUND_PROXY_COUNTRY: undefined,
  hosted: false,
  dataDir: tmpdir(),
  ...over,
});

const us = { ip: '203.0.113.9', country: 'US', org: 'AS64500 Example Hosting' };

describe('outboundProxyCheck', () => {
  it('says plainly that no proxy is set, and makes no request', async () => {
    const s = scripted([]);
    const res = await outboundProxyCheck({ config: config({ OUTBOUND_PROXY_URL: undefined }), makeHttp: s.makeHttp });
    expect(res).toMatchObject({ id: 'outbound_proxy', label: 'Outbound proxy', status: 'pass' });
    expect(res.detail).toMatch(/^Not set: .*own address/);
    expect(s.asked).toEqual([]);
  });

  it('shows the country the proxy exits in, and never the login', async () => {
    const s = scripted([json(200, us)]);
    const res = await outboundProxyCheck({ config: config(), makeHttp: s.makeHttp });
    expect(res.status).toBe('pass');
    expect(res.detail).toContain('Working through us.proxy.test:8080');
    expect(res.detail).toContain('203.0.113.9 in United States (US)');
    expect(res.detail).toContain('AS64500 Example Hosting');
    expect(JSON.stringify(res)).not.toContain(PASSWORD);
    expect(JSON.stringify(res)).not.toContain('cloudy:');
    expect(s.asked).toEqual(['https://ipinfo.io/json']);
  });

  it('passes when the country is the one asked for, and fails when it is not', async () => {
    const ok = await outboundProxyCheck({ config: config({ OUTBOUND_PROXY_COUNTRY: 'US' }), makeHttp: scripted([json(200, us)]).makeHttp });
    expect(ok.status).toBe('pass');
    expect(ok.detail).toContain('the country OUTBOUND_PROXY_COUNTRY asks for');

    const wrong = await outboundProxyCheck({ config: config({ OUTBOUND_PROXY_COUNTRY: 'US' }), makeHttp: scripted([json(200, { ...us, country: 'IN' })]).makeHttp });
    expect(wrong.status).toBe('fail');
    expect(wrong.detail).toContain('It must exit in United States (US), not India (IN)');
  });

  it('warns, and does not guess, when the address service does not name a country', async () => {
    const res = await outboundProxyCheck({ config: config({ OUTBOUND_PROXY_COUNTRY: 'US' }), makeHttp: scripted([json(200, { ip: '203.0.113.9' })]).makeHttp });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('could not be checked');
  });

  it('asks the second address service when the first does not answer', async () => {
    const s = scripted([json(429, { error: 'rate limit' }), json(200, { ip: '198.51.100.4', country: 'us' })]);
    const res = await outboundProxyCheck({ config: config(), makeHttp: s.makeHttp });
    expect(res.status).toBe('pass');
    expect(res.detail).toContain('United States (US)');
    expect(s.asked).toEqual(['https://ipinfo.io/json', 'https://api.country.is/']);
  });

  it('tries the second address service when the proxy would not open a connection to the first', async () => {
    const refused = () => new HttpTransportError('the proxy would not open a connection to the destination (403)', { sent: 'no', phase: 'connect', code: 'EPROXY_REFUSED' });
    const s = scripted([...three(refused), json(200, { ip: '198.51.100.4', country: 'US' })]);
    const res = await outboundProxyCheck({ config: config(), makeHttp: s.makeHttp });
    expect(res.status).toBe('pass');
    expect(res.detail).toContain('United States (US)');
    expect([...new Set(s.asked)]).toEqual(['https://ipinfo.io/json', 'https://api.country.is/']);
  });

  it('fails when the proxy would not open a connection to either address service', async () => {
    const refused = () => new HttpTransportError('the proxy would not open a connection to the destination (403)', { sent: 'no', phase: 'connect', code: 'EPROXY_REFUSED' });
    const res = await outboundProxyCheck({ config: config(), makeHttp: scripted([...three(refused), ...three(refused)]).makeHttp });
    expect(res.status).toBe('fail');
    expect(res.detail).toContain('(403)');
    expect(res.detail).toMatch(/provider's rules/);
  });

  it('fails, and says to check http:// against https://, when nothing at all comes back through the proxy', async () => {
    const garbled = () => new HttpTransportError('connection failed (ERR_SSL_WRONG_VERSION_NUMBER)', { sent: 'maybe', phase: 'send', code: 'ERR_SSL_WRONG_VERSION_NUMBER' });
    const res = await outboundProxyCheck({ config: config(), makeHttp: scripted([...three(garbled), ...three(garbled)]).makeHttp });
    expect(res.status).toBe('fail');
    expect(res.detail).toContain('nothing came back through the proxy (ERR_SSL_WRONG_VERSION_NUMBER)');
    expect(res.detail).toContain('http:// or https://');
  });

  it('only warns when some answer came back through the proxy, even if the other service failed', async () => {
    const garbled = () => new HttpTransportError('connection failed (ECONNRESET)', { sent: 'maybe', phase: 'send', code: 'ECONNRESET' });
    const res = await outboundProxyCheck({ config: config(), makeHttp: scripted([...three(garbled), ...three(() => json(500, {}))]).makeHttp });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('answered, but the address services did not say where it exits');
  });

  it('shows only what is safe from a stranger\'s answer', async () => {
    const res = await outboundProxyCheck({
      config: config(),
      makeHttp: scripted([json(200, { ip: '<script>alert(1)</script>', country: 'ZZZ', org: 'Evil\u0000 <b>Org</b>'.padEnd(200, 'x') })]).makeHttp,
    });
    expect(res.detail).not.toContain('<script>');
    expect(res.detail).not.toContain('<b>');
    expect(res.detail).not.toContain('\u0000');
    // Only letters, digits and the punctuation of a company name are kept.
    expect(res.detail).toContain('an unknown address in an unknown country, Evil bOrg');
    expect(res.detail.length).toBeLessThan(400);
  });

  it('warns when the proxy works but no address service says where it exits', async () => {
    const res = await outboundProxyCheck({ config: config(), makeHttp: scripted([...three(() => json(500, {})), ...three(() => json(503, {}))]).makeHttp });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('answered, but the address services did not say where it exits');
    expect(res.detail).toContain('api.country.is answered 503');
  });

  it('fails, with what to try, when the proxy cannot be used', async () => {
    const cases: [string, string, RegExp][] = [
      ['EPROXY_AUTH', 'the proxy refused the user name or password (407)', /user name and password in OUTBOUND_PROXY_URL/],
      ['EPROXY_UNREACHABLE', 'the proxy could not be reached (ECONNREFUSED)', /port 443 or 80/],
      ['EPROXY_REFUSED', 'the proxy would not open a connection to the destination (403)', /provider's rules/],
    ];
    for (const [code, message, hint] of cases) {
      const fail = () => new HttpTransportError(message, { sent: 'no', phase: 'connect', code });
      // A refused destination is the one failure that may be the address service's own: the other is tried too.
      const refusal = code === 'EPROXY_REFUSED';
      const s = scripted(refusal ? [...three(fail), ...three(fail)] : three(fail));
      const res = await outboundProxyCheck({ config: config(), makeHttp: s.makeHttp });
      expect(res.status, code).toBe('fail');
      expect(res.detail, code).toContain(message);
      expect(res.detail, code).toMatch(hint);
      expect(res.detail, code).toContain('never sent from this server');
      // A proxy that is down needs no second address service: every try was for the first one.
      expect([...new Set(s.asked)], code).toEqual(refusal ? ['https://ipinfo.io/json', 'https://api.country.is/'] : ['https://ipinfo.io/json']);
      expect(JSON.stringify(res), code).not.toContain(PASSWORD);
    }
  });

  it('does not make a request when offline', async () => {
    const s = scripted([]);
    const res = await outboundProxyCheck({ config: config(), offline: true, makeHttp: s.makeHttp });
    expect(res).toMatchObject({ status: 'pass' });
    expect(res.detail).toContain('Not tested');
    expect(s.asked).toEqual([]);
  });
});

describe('outboundProxyCheck on Hostinger: the publisher is a second program with its own settings', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const hosted = async (egress?: 'proxy' | 'direct' | 'older-build' | 'never-ran') => {
    dir = await mkdtemp(join(tmpdir(), 'cloudy-proxy-check-'));
    if (egress === 'proxy' || egress === 'direct') await writeHeartbeat(dir, PUBLISHER_HEARTBEAT, new Date(), { egress });
    if (egress === 'older-build') await writeHeartbeat(dir, PUBLISHER_HEARTBEAT, new Date());
    return dir;
  };

  it('passes when the publisher reports that it uses the proxy too', async () => {
    const res = await outboundProxyCheck({ config: config({ hosted: true, dataDir: await hosted('proxy') }), makeHttp: scripted([json(200, us)]).makeHttp });
    expect(res.status).toBe('pass');
    expect(res.detail).toContain('The publisher (cron) uses it too.');
  });

  it('fails when the publisher reports that it sends directly: posts would leave from the server\'s own address', async () => {
    const res = await outboundProxyCheck({ config: config({ hosted: true, dataDir: await hosted('direct') }), makeHttp: scripted([json(200, us)]).makeHttp });
    expect(res.status).toBe('fail');
    expect(res.detail).toContain('The publisher (cron) is NOT using the proxy');
    expect(res.detail).toContain('where the cron job reads its settings');
  });

  it('warns when the publisher has not said, or has not run', async () => {
    const older = await outboundProxyCheck({ config: config({ hosted: true, dataDir: await hosted('older-build') }), makeHttp: scripted([json(200, us)]).makeHttp });
    expect(older.status).toBe('warn');
    expect(older.detail).toContain('did not say whether it uses the proxy');
    const never = await outboundProxyCheck({ config: config({ hosted: true, dataDir: await hosted('never-ran') }), makeHttp: scripted([json(200, us)]).makeHttp });
    expect(never.status).toBe('warn');
    expect(never.detail).toContain('has not run yet');
  });

  it('warns when only the publisher has a proxy', async () => {
    const res = await outboundProxyCheck({ config: config({ hosted: true, OUTBOUND_PROXY_URL: undefined, dataDir: await hosted('proxy') }) });
    expect(res.status).toBe('warn');
    expect(res.detail).toContain('set OUTBOUND_PROXY_URL in hPanel as well');
  });

  it('does not look at the publisher on a PC, where one process does everything', async () => {
    const res = await outboundProxyCheck({ config: config({ hosted: false, dataDir: await hosted('direct') }), makeHttp: scripted([json(200, us)]).makeHttp });
    expect(res.status).toBe('pass');
    expect(res.detail).not.toContain('publisher');
  });
});

describe('the publisher heartbeat', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('carries how the publisher sends, and reads old and odd files safely', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cloudy-heartbeat-'));
    const at = new Date('2026-11-15T10:00:00.000Z');
    await writeHeartbeat(dir, PUBLISHER_HEARTBEAT, at, { egress: 'proxy' });
    expect(await readHeartbeat(dir, PUBLISHER_HEARTBEAT)).toMatchObject({ egress: 'proxy', at });
    await writeHeartbeat(dir, PUBLISHER_HEARTBEAT, at, { egress: 'direct' });
    expect((await readHeartbeat(dir, PUBLISHER_HEARTBEAT))?.egress).toBe('direct');
    // Written by a build that did not know the field.
    await writeHeartbeat(dir, PUBLISHER_HEARTBEAT, at);
    expect((await readHeartbeat(dir, PUBLISHER_HEARTBEAT))?.egress).toBeNull();
    // A file that says something else is not believed.
    await mkdir(join(dir, 'heartbeat'), { recursive: true });
    await writeFile(join(dir, 'heartbeat', 'publisher.json'), JSON.stringify({ at: at.toISOString(), pid: 1, egress: 'tor' }));
    expect((await readHeartbeat(dir, PUBLISHER_HEARTBEAT))?.egress).toBeNull();
  });
});
