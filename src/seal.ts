import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Credentials and message bodies at rest: AES-256-GCM, a fresh 12-byte nonce for each value, and associated data that
 * ties each value to its binding and field, so a value copied to another row or field does not open.
 * Format: `v<version>.<nonce>.<tag>.<ciphertext>`, each part base64url.
 */
export class Sealer {
  private readonly current: number;

  constructor(private readonly keys: Map<number, Buffer>) {
    if (keys.size === 0) throw new Error('at least one seal key is required');
    for (const key of keys.values()) if (key.length !== 32) throw new Error('seal keys must be 32 bytes');
    this.current = Math.max(...keys.keys());
  }

  seal(plain: string, aad: string): string {
    const key = this.keys.get(this.current)!;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return `v${this.current}.${nonce.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
  }

  open(sealed: string, aad: string): string {
    const match = /^v(\d{1,4})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]*)$/.exec(sealed);
    if (!match) throw new SealError();
    const key = this.keys.get(Number(match[1]));
    if (!key) throw new SealError();
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(match[2]!, 'base64url'));
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(match[3]!, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(match[4]!, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      throw new SealError();
    }
  }

  /** True when the value was sealed with an older key and should be sealed again. */
  stale(sealed: string): boolean {
    return !sealed.startsWith(`v${this.current}.`);
  }

  /** A key for signing setup cookies, derived from the current seal key so the service needs one secret, not two. */
  signingKey(): Buffer {
    return Buffer.from(hkdfSync('sha256', this.keys.get(this.current)!, Buffer.alloc(0), 'nomi-connector/session-cookie/v1', 32));
  }

  /** A keyed digest for lookups by a secret value (for example a pairing code) without storing the value. */
  digest(value: string, purpose: string): string {
    return createHmac('sha256', this.signingKey()).update(`${purpose}\u0000${value}`).digest('base64url');
  }
}

export class SealError extends Error {
  constructor() {
    super('sealed value could not be opened');
    this.name = 'SealError';
  }
}

/** The associated data for one field of one binding. */
export const fieldAad = (bindingId: string, field: string) => `nomi-connector:${bindingId}:${field}`;
