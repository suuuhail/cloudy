/**
 * Envelope encryption for credentials (PLAN §4.6, first-run.md §6 `credential`).
 *
 * - Each record gets a fresh random 256-bit data key (DEK). The secret is encrypted with the DEK
 *   (AES-256-GCM, 96-bit random nonce); the DEK is encrypted ("wrapped") with the key-encryption key
 *   (KEK, `CLOUDCLIPP_KEK`, AES-256-GCM, its own nonce).
 * - `ciphertext` and `wrapped_dek` carry their 16-byte GCM tag at the end.
 * - `key_id` names the KEK that wrapped the DEK, so a rotated KEK can unwrap old records and
 *   `rewrap()` moves them to the current KEK without touching the ciphertext.
 * - Optional `aad` binds a record to its context (use `credentialAad(id)`): a ciphertext copied to
 *   another row will not decrypt.
 * - Plaintext never appears in errors or logs. Decrypt inside the worker at call time (I9).
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DATA_AAD_PREFIX = 'cloudclipp/vault/data/v1|';
const DEK_AAD_PREFIX = 'cloudclipp/vault/dek/v1|';

export interface SealedSecret {
  ciphertext: Buffer;
  nonce: Buffer;
  wrappedDek: Buffer;
  dekNonce: Buffer;
  keyId: string;
}

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

/** Stable, non-reversible id of a KEK: `k1-` + 16 hex chars of SHA-256 over a labelled key. */
export function keyIdFor(kek: Buffer): string {
  return 'k1-' + createHash('sha256').update('cloudclipp/key-id/v1|').update(kek).digest('hex').slice(0, 16);
}

export function decodeKek(base64: string): Buffer {
  const key = Buffer.from(base64.trim(), 'base64');
  if (key.length !== KEY_BYTES) throw new VaultError('CLOUDCLIPP_KEK must decode to exactly 32 bytes');
  return key;
}

/** Context binding for a credential row. */
export function credentialAad(credentialId: string): string {
  return `credential:${credentialId}`;
}

function encrypt(key: Buffer, plaintext: Buffer, aad: string): { data: Buffer; nonce: Buffer } {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { data, nonce };
}

function decrypt(key: Buffer, data: Buffer, nonce: Buffer, aad: string): Buffer {
  if (nonce.length !== NONCE_BYTES || data.length < TAG_BYTES) throw new VaultError('malformed vault record');
  const decipher = createDecipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new VaultError('vault record could not be decrypted (wrong key, wrong context, or tampered data)');
  }
}

export interface VaultKeys {
  /** KEK used to wrap new records. */
  current: Buffer;
  /** Older KEKs still accepted for unwrapping (rotation). */
  previous?: Buffer[];
}

export class Vault {
  readonly keyId: string;
  readonly #current: Buffer;
  readonly #keys: Map<string, Buffer>;

  constructor(keys: VaultKeys) {
    if (keys.current.length !== KEY_BYTES) throw new VaultError('KEK must be 32 bytes');
    this.#current = Buffer.from(keys.current);
    this.keyId = keyIdFor(this.#current);
    this.#keys = new Map([[this.keyId, this.#current]]);
    for (const k of keys.previous ?? []) {
      if (k.length !== KEY_BYTES) throw new VaultError('KEK must be 32 bytes');
      this.#keys.set(keyIdFor(k), Buffer.from(k));
    }
  }

  static fromBase64(current: string, previous: string[] = []): Vault {
    return new Vault({ current: decodeKek(current), previous: previous.map(decodeKek) });
  }

  /** Encrypts `plaintext` under a fresh DEK wrapped by the current KEK. */
  seal(plaintext: Buffer | string, opts: { aad?: string } = {}): SealedSecret {
    const dek = randomBytes(KEY_BYTES);
    try {
      const body = encrypt(dek, typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext, DATA_AAD_PREFIX + (opts.aad ?? ''));
      const wrapped = encrypt(this.#current, dek, DEK_AAD_PREFIX + this.keyId);
      return { ciphertext: body.data, nonce: body.nonce, wrappedDek: wrapped.data, dekNonce: wrapped.nonce, keyId: this.keyId };
    } finally {
      dek.fill(0);
    }
  }

  open(sealed: SealedSecret, opts: { aad?: string } = {}): Buffer {
    const kek = this.#keys.get(sealed.keyId);
    if (!kek) throw new VaultError(`no key-encryption key with id ${sealed.keyId} is configured`);
    const dek = decrypt(kek, sealed.wrappedDek, sealed.dekNonce, DEK_AAD_PREFIX + sealed.keyId);
    try {
      return decrypt(dek, sealed.ciphertext, sealed.nonce, DATA_AAD_PREFIX + (opts.aad ?? ''));
    } finally {
      dek.fill(0);
    }
  }

  sealJson(value: unknown, opts: { aad?: string } = {}): SealedSecret {
    return this.seal(JSON.stringify(value), opts);
  }

  /** Returns the parsed JSON as `unknown`: validate it with a zod schema before use. */
  openJson(sealed: SealedSecret, opts: { aad?: string } = {}): unknown {
    const buf = this.open(sealed, opts);
    try {
      return JSON.parse(buf.toString('utf8')) as unknown;
    } finally {
      buf.fill(0);
    }
  }

  /** True when the record was wrapped by an older KEK. */
  needsRewrap(sealed: Pick<SealedSecret, 'keyId'>): boolean {
    return sealed.keyId !== this.keyId;
  }

  /** Rotation helper: re-wraps the DEK under the current KEK; the ciphertext is unchanged. */
  rewrap(sealed: SealedSecret): SealedSecret {
    if (!this.needsRewrap(sealed)) return sealed;
    const kek = this.#keys.get(sealed.keyId);
    if (!kek) throw new VaultError(`no key-encryption key with id ${sealed.keyId} is configured`);
    const dek = decrypt(kek, sealed.wrappedDek, sealed.dekNonce, DEK_AAD_PREFIX + sealed.keyId);
    try {
      const wrapped = encrypt(this.#current, dek, DEK_AAD_PREFIX + this.keyId);
      return { ...sealed, wrappedDek: wrapped.data, dekNonce: wrapped.nonce, keyId: this.keyId };
    } finally {
      dek.fill(0);
    }
  }

  /**
   * Derives a purpose-bound subkey from the current KEK (HKDF-SHA256). Used for the signed media URL
   * HMAC (`deriveKey('media-url')`, first-run.md §8). Changing the KEK invalidates outstanding URLs.
   */
  deriveKey(purpose: string, length = 32): Buffer {
    return Buffer.from(hkdfSync('sha256', this.#current, Buffer.alloc(0), `cloudclipp/subkey/v1|${purpose}`, length));
  }
}

/** Column mapping for the `credential` table. */
export function toCredentialColumns(s: SealedSecret): {
  ciphertext: Buffer;
  nonce: Buffer;
  wrapped_dek: Buffer;
  dek_nonce: Buffer;
  key_id: string;
} {
  return { ciphertext: s.ciphertext, nonce: s.nonce, wrapped_dek: s.wrappedDek, dek_nonce: s.dekNonce, key_id: s.keyId };
}

export function fromCredentialColumns(row: {
  ciphertext: Buffer;
  nonce: Buffer;
  wrapped_dek: Buffer;
  dek_nonce: Buffer;
  key_id: string;
}): SealedSecret {
  return { ciphertext: row.ciphertext, nonce: row.nonce, wrappedDek: row.wrapped_dek, dekNonce: row.dek_nonce, keyId: row.key_id };
}

let processVault: Vault | undefined;

export function setVault(v: Vault | undefined): void {
  processVault = v;
}

export function getVault(): Vault {
  if (!processVault) throw new Error('vault is not initialised: call setVault(Vault.fromBase64(config.CLOUDCLIPP_KEK))');
  return processVault;
}
