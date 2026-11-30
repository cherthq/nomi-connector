import { fieldAad, type Sealer } from '../seal.js';
import type { SecretName, Store } from '../store/types.js';

/** Plain secrets of a binding, sealed on the way into the store and opened on the way out. Never logged. */
export class Secrets {
  constructor(private readonly store: Store, private readonly sealer: Sealer) {}

  async get(bindingId: string, name: SecretName): Promise<string | undefined> {
    const sealed = await this.store.getSecret(bindingId, name);
    if (sealed === undefined) return undefined;
    const plain = this.sealer.open(sealed, fieldAad(bindingId, name));
    // A value sealed under an older key is sealed again under the current one, but only while it is unchanged: a
    // disconnect or a new key between the read and this write must win.
    if (this.sealer.stale(sealed)) await this.store.replaceSecret(bindingId, name, sealed, this.sealer.seal(plain, fieldAad(bindingId, name)));
    return plain;
  }

  async set(bindingId: string, name: SecretName, plain: string | null): Promise<void> {
    await this.store.setSecret(bindingId, name, plain === null ? null : this.sealer.seal(plain, fieldAad(bindingId, name)));
  }

  /** Seals a message body for the journal, bound to its binding, message and role (`text` or `reply`). */
  sealBody(bindingId: string, messageId: string, role: 'text' | 'reply', plain: string): string {
    return this.sealer.seal(plain, fieldAad(bindingId, `${role}:${messageId}`));
  }

  openBody(bindingId: string, messageId: string, role: 'text' | 'reply', sealed: string): string {
    return this.sealer.open(sealed, fieldAad(bindingId, `${role}:${messageId}`));
  }
}
