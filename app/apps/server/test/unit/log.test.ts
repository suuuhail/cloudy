import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, isSecretKey, redactDeep, redactString, REDACTED } from '../../src/log';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { lines, log: createLogger({ level: 'debug', destination }) };
}

describe('log redaction (first-run.md §12)', () => {
  it('knows the secret field names in any case or spelling', () => {
    for (const k of ['authorization', 'Authorization', 'access_token', 'accessToken', 'refresh_token', 'refreshToken', 'client_secret', 'clientSecret', 'code', 'token']) {
      expect(isSecretKey(k), k).toBe(true);
    }
    for (const k of ['platformCode', 'tokens', 'delivery_id', 'message']) expect(isSecretKey(k), k).toBe(false);
  });

  it('redacts secret fields at any depth', () => {
    const out = redactDeep({ a: { b: [{ access_token: 'x1', ok: 1 }] }, headers: { Authorization: 'Bearer y' }, code: 'oauthcode' }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toMatch(/x1|oauthcode|Bearer y/);
    expect(out.code).toBe(REDACTED);
  });

  it('masks secrets inside strings', () => {
    expect(redactString('GET https://graph.instagram.com/me?fields=id&access_token=IGQV123')).toBe(
      `GET https://graph.instagram.com/me?fields=id&access_token=${REDACTED}`,
    );
    expect(redactString('Authorization: Bearer ya29.abc')).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(redactString('{"refresh_token":"1//abc","x":1}')).toBe(`{"refresh_token":"${REDACTED}","x":1}`);
  });

  it('never writes secrets to the log stream', () => {
    const { lines, log } = capture();
    log.info({ delivery_id: 'd1', request: { headers: { authorization: 'Bearer s3cr3t' }, body: { client_secret: 'cs', nested: { token: 't0k' } } } }, 'calling with access_token=leak1');
    log.child({ refresh_token: 'rt-child' }).warn('child');
    const err = Object.assign(new Error('failed for code=abc123'), { token: 'errtok' });
    log.error({ err }, 'boom');
    const all = lines.join('\n');
    for (const secret of ['s3cr3t', 'cs"', 't0k', 'leak1', 'rt-child', 'abc123', 'errtok']) expect(all, secret).not.toContain(secret);
    expect(all).toContain('d1');
  });
});
