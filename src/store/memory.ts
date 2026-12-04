import type { AnalyticsInput, AnalyticsRow } from '../analytics.js';
import { randomUUID } from 'node:crypto';
import type {
  Binding, BindingPatch, BindingState, CallPatch, CallRecord, InboundMessage, InboundPatch, InboundState, InboundTally, SecretName, SetupSession,
  SetupSessionPatch, Store,
} from './types.js';

/** State in memory, for tests and local runs. Same behaviour as the Postgres store, including the forward-only moves. */
export class MemoryStore implements Store {
  private readonly bindings = new Map<string, Binding>();
  private readonly secrets = new Map<string, string>();
  private readonly inbound = new Map<string, InboundMessage>();
  private readonly calls = new Map<string, CallRecord>();
  private readonly sessions = new Map<string, SetupSession>();
  private readonly notices = new Map<string, Date>();

  private readonly analytics = new Map<string, AnalyticsRow>();
  async recordAnalytics(input: AnalyticsInput): Promise<void> {
    const day = input.at.toISOString().slice(0,10), key = `${input.visitorId}:${day}:${input.event}`;
    const old = this.analytics.get(key);
    this.analytics.set(key, { visitorId: input.visitorId, event: input.event, day, firstAt: old?.firstAt ?? input.at, lastAt: input.at, count: (old?.count ?? 0) + 1 });
  }
  async listAnalytics(since: Date, limit: number): Promise<AnalyticsRow[]> {
    return [...this.analytics.values()].filter(r => r.day >= since.toISOString().slice(0,10)).sort((a,b) => a.firstAt.getTime()-b.firstAt.getTime()).slice(0,limit).map(r => ({ ...r }));
  }
  async pruneAnalytics(before: Date): Promise<void> {
    for (const [key,row] of this.analytics) if (row.day < before.toISOString().slice(0,10)) this.analytics.delete(key);
  }

  async migrate(): Promise<void> {}
  async close(): Promise<void> {}

  async createBinding(): Promise<Binding> {
    const now = new Date();
    const binding: Binding = {
      id: randomUUID(), state: 'setup', reason: null, chertProjectId: null, chertLineId: null, lineNumber: null, ownerLast4: null,
      nomiId: null, nomiName: null, voiceChoice: null, chertLoginExpiresAt: null, connectorBindingId: null, connectorScope: null, messagesSince: null,
      createdAt: now, updatedAt: now,
    };
    this.bindings.set(binding.id, binding);
    return { ...binding };
  }

  async getBinding(id: string): Promise<Binding | undefined> {
    const binding = this.bindings.get(id);
    return binding ? { ...binding } : undefined;
  }

  async updateBinding(id: string, patch: BindingPatch): Promise<Binding> {
    const binding = this.bindings.get(id);
    if (!binding) throw new Error('binding not found');
    const next = { ...binding, ...patch, updatedAt: new Date() };
    this.bindings.set(id, next);
    return { ...next };
  }

  async listBindings(states: BindingState[]): Promise<Binding[]> {
    return [...this.bindings.values()].filter(b => states.includes(b.state)).map(b => ({ ...b }));
  }

  async getSecret(bindingId: string, name: SecretName): Promise<string | undefined> {
    return this.secrets.get(`${bindingId}:${name}`);
  }

  async setSecret(bindingId: string, name: SecretName, sealed: string | null): Promise<void> {
    if (sealed === null) this.secrets.delete(`${bindingId}:${name}`);
    else this.secrets.set(`${bindingId}:${name}`, sealed);
  }

  async replaceSecret(bindingId: string, name: SecretName, expected: string, sealed: string): Promise<boolean> {
    const key = `${bindingId}:${name}`;
    if (this.secrets.get(key) !== expected) return false;
    this.secrets.set(key, sealed);
    return true;
  }

  async clearSecrets(bindingId: string): Promise<void> {
    for (const key of [...this.secrets.keys()]) if (key.startsWith(`${bindingId}:`)) this.secrets.delete(key);
  }

  async insertInbound(message: Omit<InboundMessage, 'receivedAt' | 'updatedAt'>): Promise<boolean> {
    const key = `${message.bindingId}:${message.chertMessageId}`;
    if (this.inbound.has(key)) return false;
    const now = new Date();
    this.inbound.set(key, { ...message, receivedAt: now, updatedAt: now });
    return true;
  }

  async getInbound(bindingId: string, chertMessageId: string): Promise<InboundMessage | undefined> {
    const message = this.inbound.get(`${bindingId}:${chertMessageId}`);
    return message ? { ...message } : undefined;
  }

  async transitionInbound(bindingId: string, chertMessageId: string, from: InboundState[], patch: InboundPatch): Promise<InboundMessage | undefined> {
    const key = `${bindingId}:${chertMessageId}`;
    const message = this.inbound.get(key);
    if (!message || !from.includes(message.state)) return undefined;
    const next = { ...message, ...patch, updatedAt: new Date() };
    this.inbound.set(key, next);
    return { ...next };
  }

  async listInbound(bindingId: string, states: InboundState[], limit: number): Promise<InboundMessage[]> {
    return [...this.inbound.values()]
      .filter(m => m.bindingId === bindingId && states.includes(m.state))
      .sort((a, b) => a.chertCreatedAt.getTime() - b.chertCreatedAt.getTime() || a.chertMessageId.localeCompare(b.chertMessageId))
      .slice(0, limit)
      .map(m => ({ ...m }));
  }

  async listInboundInState(state: InboundState): Promise<InboundMessage[]> {
    return [...this.inbound.values()].filter(m => m.state === state).map(m => ({ ...m }));
  }

  async findInboundByReply(bindingId: string, replyChertId: string): Promise<InboundMessage | undefined> {
    for (const message of this.inbound.values()) {
      if (message.bindingId === bindingId && message.replyChertId === replyChertId) return { ...message };
    }
    return undefined;
  }

  async claimNotice(bindingId: string, kind: string, at: Date, quietSince: Date): Promise<boolean> {
    const key = `${bindingId}:${kind}`;
    const last = this.notices.get(key);
    if (last && last.getTime() > quietSince.getTime()) return false;
    this.notices.set(key, new Date(at));
    return true;
  }

  async releaseNotice(bindingId: string, kind: string, at: Date): Promise<void> {
    const key = `${bindingId}:${kind}`;
    if (this.notices.get(key)?.getTime() === at.getTime()) this.notices.delete(key);
  }

  async upsertCall(record: CallRecord): Promise<void> {
    this.calls.set(`${record.bindingId}:${record.callId}`, { ...record, metrics: { ...record.metrics } });
  }

  async getCall(bindingId: string, callId: string): Promise<CallRecord | undefined> {
    const call = this.calls.get(`${bindingId}:${callId}`);
    return call ? { ...call, metrics: { ...call.metrics } } : undefined;
  }

  async updateCall(bindingId: string, callId: string, patch: CallPatch): Promise<CallRecord | undefined> {
    const key = `${bindingId}:${callId}`;
    const call = this.calls.get(key);
    if (!call) return undefined;
    const next = { ...call, ...patch, metrics: { ...call.metrics, ...(patch.metrics ?? {}) } };
    this.calls.set(key, next);
    return { ...next, metrics: { ...next.metrics } };
  }

  async listOpenCalls(): Promise<CallRecord[]> {
    return [...this.calls.values()].filter(c => !['ended', 'failed', 'declined'].includes(c.state)).map(c => ({ ...c }));
  }

  async createSetupSession(bindingId: string, expiresAt: Date): Promise<SetupSession> {
    const session: SetupSession = {
      id: randomUUID(), bindingId, deviceCodeSealed: null, pairingDigest: null, pairingExpiresAt: null, onboardingSealed: null,
      phoneVerifiedAt: null, expiresAt, createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return { ...session };
  }

  async getSetupSession(id: string): Promise<SetupSession | undefined> {
    const session = this.sessions.get(id);
    return session ? { ...session } : undefined;
  }

  async updateSetupSession(id: string, patch: SetupSessionPatch): Promise<SetupSession> {
    const session = this.sessions.get(id);
    if (!session) throw new Error('setup session not found');
    const next = { ...session, ...patch };
    this.sessions.set(id, next);
    return { ...next };
  }

  async deleteSetupSession(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  async findSetupSessionByPairing(pairingDigest: string): Promise<SetupSession | undefined> {
    for (const session of this.sessions.values()) if (session.pairingDigest === pairingDigest) return { ...session };
    return undefined;
  }

  async ping(): Promise<void> {}

  async tallyInboundSince(since: Date): Promise<InboundTally[]> {
    const tallies = new Map<string, InboundTally>();
    for (const m of this.inbound.values()) {
      if (m.receivedAt.getTime() < since.getTime()) continue;
      const key = JSON.stringify([m.state, m.outcome, m.replyChertState]);
      const tally = tallies.get(key) ?? { state: m.state, outcome: m.outcome, replyChertState: m.replyChertState, count: 0 };
      tally.count += 1;
      tallies.set(key, tally);
    }
    return [...tallies.values()];
  }

  async listCallsSince(since: Date, limit: number): Promise<CallRecord[]> {
    return [...this.calls.values()]
      .filter(c => c.offeredAt.getTime() >= since.getTime())
      .sort((a, b) => b.offeredAt.getTime() - a.offeredAt.getTime())
      .slice(0, limit)
      .map(c => ({ ...c, metrics: { ...c.metrics } }));
  }
}
