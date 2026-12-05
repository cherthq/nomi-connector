import { fieldAad, type Sealer } from '../seal.js';
import type { SecretName, Store } from '../store/types.js';
import { ChertError, type ChertControl, type NomiGrant } from '../chert/control.js';

/** Plain secrets of a binding, sealed on the way into the store and opened on the way out. Never logged. */
export class Secrets {
  private readonly refreshing=new Map<string,Promise<string>>();
  constructor(private readonly store: Store, private readonly sealer: Sealer, private readonly control?:ChertControl) {}

  async get(bindingId: string, name: SecretName): Promise<string | undefined> {
    if((name==='chert_login'||name==='chert_api_key')&&await this.store.getSecret(bindingId,'chert_grant')!==undefined) {
      const pending=this.refreshing.get(bindingId);if(pending)return pending;
      const work=this.access(bindingId);this.refreshing.set(bindingId,work);
      try{return await work;}finally{this.refreshing.delete(bindingId);}
    }
    const sealed = await this.store.getSecret(bindingId, name);
    if (sealed === undefined) return undefined;
    const plain = this.sealer.open(sealed, fieldAad(bindingId, name));
    // A value sealed under an older key is sealed again under the current one, but only while it is unchanged: a
    // disconnect or a new key between the read and this write must win.
    if (this.sealer.stale(sealed)) await this.store.replaceSecret(bindingId, name, sealed, this.sealer.seal(plain, fieldAad(bindingId, name)));
    return plain;
  }

  private async access(bindingId:string):Promise<string> {
    const sealed=await this.store.getSecret(bindingId,'chert_grant');
    if(!sealed)throw new ChertError('unauthorized',401,'nomi_invalid');
    const g=JSON.parse(this.sealer.open(sealed,fieldAad(bindingId,'chert_grant'))) as NomiGrant;
    if(!g.access?.startsWith('fna_')||!g.refresh?.startsWith('fnr_')||!Number.isFinite(g.expiresAt))throw new ChertError('unauthorized',401,'nomi_invalid');
    if(g.expiresAt>Date.now()+60_000)return g.access;
    if(!this.control)throw new ChertError('unauthorized',401,'nomi_invalid');
    const next=await this.control.refreshGrant(g.refresh);
    if(next.projectId!==g.projectId||next.lineId!==g.lineId||next.phone!==g.phone)throw new ChertError('unauthorized',401,'nomi_invalid');
    const saved=await this.store.replaceSecret(bindingId,'chert_grant',sealed,this.sealer.seal(JSON.stringify(next),fieldAad(bindingId,'chert_grant')));
    if(!saved)throw new ChertError('unauthorized',401,'nomi_invalid');
    return next.access;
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
