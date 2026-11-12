import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { credentialAad, fromCredentialColumns, keyIdFor, toCredentialColumns, Vault, VaultError } from '../../src/vault/index';

const kek = () => randomBytes(32);

describe('vault (AES-256-GCM envelope)', () => {
  it('round-trips strings, bytes and JSON', () => {
    const v = new Vault({ current: kek() });
    expect(v.open(v.seal('hello')).toString()).toBe('hello');
    const bytes = randomBytes(1000);
    expect(v.open(v.seal(bytes)).equals(bytes)).toBe(true);
    expect(v.openJson(v.sealJson({ accessToken: 'abc', n: 1 }))).toEqual({ accessToken: 'abc', n: 1 });
  });

  it('uses a fresh data key and nonces per record', () => {
    const v = new Vault({ current: kek() });
    const a = v.seal('same');
    const b = v.seal('same');
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect(a.wrappedDek.equals(b.wrappedDek)).toBe(false);
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.nonce).toHaveLength(12);
    expect(a.dekNonce).toHaveLength(12);
    expect(a.wrappedDek).toHaveLength(32 + 16); // DEK + GCM tag
    expect(a.ciphertext).toHaveLength(4 + 16);
    expect(a.ciphertext.toString('utf8')).not.toContain('same');
  });

  it('records a stable key id that does not reveal the key', () => {
    const key = kek();
    const v = new Vault({ current: key });
    expect(v.keyId).toMatch(/^k1-[0-9a-f]{16}$/);
    expect(v.keyId).toBe(keyIdFor(key));
    expect(v.seal('x').keyId).toBe(v.keyId);
    expect(v.keyId).not.toContain(key.toString('hex').slice(0, 16));
  });

  it('detects tampering, a wrong key and a wrong context', () => {
    const v = new Vault({ current: kek() });
    const s = v.seal('secret', { aad: credentialAad('c1') });
    expect(v.open(s, { aad: credentialAad('c1') }).toString()).toBe('secret');
    expect(() => v.open(s, { aad: credentialAad('c2') })).toThrow(VaultError);
    expect(() => v.open(s)).toThrow(VaultError);
    const flipped = Buffer.from(s.ciphertext);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(() => v.open({ ...s, ciphertext: flipped }, { aad: credentialAad('c1') })).toThrow(VaultError);
    const other = new Vault({ current: kek() });
    expect(() => other.open(s, { aad: credentialAad('c1') })).toThrow(/no key-encryption key/);
    expect(() => other.open({ ...s, keyId: other.keyId }, { aad: credentialAad('c1') })).toThrow(VaultError);
  });

  it('never puts the plaintext in error messages', () => {
    const v = new Vault({ current: kek() });
    const s = v.seal('top-secret-token');
    try {
      new Vault({ current: kek() }).open({ ...s, keyId: 'k1-0000000000000000' });
    } catch (err) {
      expect(String(err)).not.toContain('top-secret-token');
    }
  });

  it('rotates: old records open with the previous key and rewrap to the current one', () => {
    const oldKey = kek();
    const newKey = kek();
    const before = new Vault({ current: oldKey });
    const sealed = before.sealJson({ refreshToken: 'r' }, { aad: 'credential:x' });
    const after = new Vault({ current: newKey, previous: [oldKey] });
    expect(after.needsRewrap(sealed)).toBe(true);
    expect(after.openJson(sealed, { aad: 'credential:x' })).toEqual({ refreshToken: 'r' });
    const rewrapped = after.rewrap(sealed);
    expect(rewrapped.keyId).toBe(after.keyId);
    expect(rewrapped.ciphertext.equals(sealed.ciphertext)).toBe(true);
    expect(after.needsRewrap(rewrapped)).toBe(false);
    expect(new Vault({ current: newKey }).openJson(rewrapped, { aad: 'credential:x' })).toEqual({ refreshToken: 'r' });
  });

  it('maps to and from credential columns', () => {
    const v = new Vault({ current: kek() });
    const s = v.seal('abc');
    expect(v.open(fromCredentialColumns(toCredentialColumns(s))).toString()).toBe('abc');
  });

  it('derives stable, purpose-bound subkeys', () => {
    const key = kek();
    const v1 = new Vault({ current: key });
    const v2 = new Vault({ current: key });
    expect(v1.deriveKey('media-url').equals(v2.deriveKey('media-url'))).toBe(true);
    expect(v1.deriveKey('media-url').equals(v1.deriveKey('other'))).toBe(false);
    expect(v1.deriveKey('media-url').equals(key)).toBe(false);
  });

  it('rejects keys that are not 32 bytes', () => {
    expect(() => Vault.fromBase64(randomBytes(16).toString('base64'))).toThrow(VaultError);
    expect(() => Vault.fromBase64(randomBytes(32).toString('base64'))).not.toThrow();
  });
});
