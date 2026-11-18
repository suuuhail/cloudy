/**
 * The address of the outbound proxy (OUTBOUND_PROXY_URL; docs/adr/0008-outbound-proxy.md).
 *
 * The value holds the proxy's user name and password. Nothing here puts it into a message or an
 * error: a problem is described, never quoted. The label shown in the doctor is host and port only.
 */

/** What is wrong with a proxy address, or null when it can be used. The text never repeats the value. */
export function proxyUrlProblem(value: string): string | null {
  if (!URL.canParse(value)) {
    return 'must look like http://USER:PASSWORD@HOST:PORT (percent-encode special characters in the password, such as # as %23 and @ as %40)';
  }
  const url = new URL(value);
  if (/^socks/i.test(url.protocol)) {
    return 'SOCKS proxies are not supported yet: use the provider\'s HTTP or HTTPS proxy address (http://… or https://…)';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'must start with http:// or https:// (the proxy must accept HTTP CONNECT)';
  }
  if (url.hostname === '') return 'needs a host name';
  // An https proxy's certificate is checked against its name; with an IP address that check
  // cannot run, and the connection fails in a way that looks like "maybe sent".
  if (url.protocol === 'https:' && (/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) || url.hostname.startsWith('['))) {
    return 'starts with https://, so it needs the proxy\'s host name (the name on its certificate), not an IP address';
  }
  if ((url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') {
    return 'must be only the scheme, USER:PASSWORD, the host and the port: no path, no ?options (percent-encode special characters in the password, such as # as %23)';
  }
  return null;
}

export interface ParsedProxyUrl {
  /** The address as given, credentials included. Hand it to the connection code and nowhere else. */
  readonly href: string;
  /** `host:port` for the doctor and the logs. Never holds the user name or the password. */
  readonly label: string;
}

/** Parses a proxy address; throws a plain error that does not repeat the value when it is unusable. */
export function parseProxyUrl(value: string): ParsedProxyUrl {
  const problem = proxyUrlProblem(value);
  if (problem !== null) throw new Error(`The outbound proxy address ${problem}`);
  const url = new URL(value);
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  return { href: url.href, label: `${url.hostname}:${port}` };
}
