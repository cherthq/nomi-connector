import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/store/memory.js';
import { PostgresStore } from '../src/store/postgres.js';
import type { InboundTally, Store } from '../src/store/types.js';
import { startPostgres, type TestPostgres } from './helpers/postgres.js';

/** The same contract for both stores: the message loop and the call holder rely on these exact behaviours. */
function contract(name: string, make: () => Promise<Store>) {
  describe(`${name} store`, () => {
    let store: Store;
    beforeAll(async () => { store = await make(); await store.migrate(); await store.migrate(); });

    it('persists daily analytics atomically, isolates visitors, and prunes only old days', async () => {
      const id = '88888888-8888-4888-8888-888888888888';
      const at = new Date('2026-12-04T20:00:00Z');
      await Promise.all([store.recordAnalytics({ visitorId:id,event:'view',at }),store.recordAnalytics({ visitorId:id,event:'view',at })]);
      await store.recordAnalytics({ visitorId:id,event:'engaged',at });
      await store.recordAnalytics({ visitorId:id,event:'view',at:new Date('2026-12-03T20:00:00Z') });
      const rows = await store.listAnalytics(new Date('2026-12-04T00:00:00Z'),10);
      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.event === 'view')).toMatchObject({ visitorId:id,day:'2026-12-04',count:2 });
      await store.pruneAnalytics(new Date('2026-12-04T00:00:00Z'));
      expect(await store.listAnalytics(new Date('2026-12-01T00:00:00Z'),10)).toHaveLength(2);
    });

    it('creates a binding in setup, patches it and lists by state', async () => {
      const binding = await store.createBinding();
      expect(binding.state).toBe('setup');
      expect(binding.voiceChoice).toBeNull();
      await store.updateBinding(binding.id, { voiceChoice: 'ash' });
      expect((await store.getBinding(binding.id))!.voiceChoice).toBe('ash');
      await store.updateBinding(binding.id, { voiceChoice: null });
      expect((await store.getBinding(binding.id))!.voiceChoice).toBeNull();
      const ready = await store.updateBinding(binding.id, {
        state: 'ready', ownerLast4: '4567', connectorScope: { binding_id: 'b1', connection_generation: 3 }, messagesSince: new Date('2026-11-30T10:00:00Z'),
      });
      expect(ready).toMatchObject({ state: 'ready', ownerLast4: '4567', connectorScope: { binding_id: 'b1', connection_generation: 3 } });
      expect(ready.messagesSince?.toISOString()).toBe('2026-11-30T10:00:00.000Z');
      expect((await store.listBindings(['ready'])).map(b => b.id)).toContain(binding.id);
      expect((await store.listBindings(['disconnected'])).map(b => b.id)).not.toContain(binding.id);
    });

    it('stores, replaces, removes and clears secrets', async () => {
      const { id } = await store.createBinding();
      await store.setSecret(id, 'nomi_api_key', 'v1.a');
      await store.setSecret(id, 'nomi_api_key', 'v1.b');
      await store.setSecret(id, 'chert_api_key', 'v1.c');
      expect(await store.getSecret(id, 'nomi_api_key')).toBe('v1.b');
      await store.setSecret(id, 'nomi_api_key', null);
      expect(await store.getSecret(id, 'nomi_api_key')).toBeUndefined();
      await store.clearSecrets(id);
      expect(await store.getSecret(id, 'chert_api_key')).toBeUndefined();
    });

    it('replaces a secret only while it still has the expected value', async () => {
      const { id } = await store.createBinding();
      await store.setSecret(id, 'nomi_api_key', 'v1.old');
      expect(await store.replaceSecret(id, 'nomi_api_key', 'v1.other', 'v2.new')).toBe(false);
      expect(await store.getSecret(id, 'nomi_api_key')).toBe('v1.old');
      expect(await store.replaceSecret(id, 'nomi_api_key', 'v1.old', 'v2.new')).toBe(true);
      expect(await store.getSecret(id, 'nomi_api_key')).toBe('v2.new');
      await store.clearSecrets(id);
      expect(await store.replaceSecret(id, 'nomi_api_key', 'v2.new', 'v3.again')).toBe(false);
      expect(await store.getSecret(id, 'nomi_api_key')).toBeUndefined();
    });

    it('journals a message once and moves it only from the expected state', async () => {
      const { id } = await store.createBinding();
      const row = {
        bindingId: id, chertMessageId: 'm1', chertCreatedAt: new Date('2026-11-30T10:00:01Z'), state: 'queued' as const, textSealed: 'v1.t',
        replySealed: null, replyChertId: null, replyChertState: null, outcome: null, attempts: 0, notBefore: null,
      };
      expect(await store.insertInbound(row)).toBe(true);
      expect(await store.insertInbound(row)).toBe(false);
      const [first, second] = await Promise.all([
        store.transitionInbound(id, 'm1', ['queued'], { state: 'nomi_pending', attempts: 1 }),
        store.transitionInbound(id, 'm1', ['queued'], { state: 'nomi_pending', attempts: 1 }),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
      expect(await store.transitionInbound(id, 'm1', ['queued'], { state: 'skipped' })).toBeUndefined();
      const moved = await store.transitionInbound(id, 'm1', ['nomi_pending'], { state: 'reply_pending', textSealed: null, replySealed: 'v1.r' });
      expect(moved).toMatchObject({ state: 'reply_pending', textSealed: null, replySealed: 'v1.r', attempts: 1 });
      expect((await store.listInboundInState('reply_pending')).map(m => m.chertMessageId)).toContain('m1');
    });

    it('lists messages in Chert time order', async () => {
      const { id } = await store.createBinding();
      for (const [mid, at] of [['c', 3], ['a', 1], ['b', 2]] as const) {
        await store.insertInbound({
          bindingId: id, chertMessageId: mid, chertCreatedAt: new Date(Date.UTC(2026, 10, 30, 10, 0, at)), state: 'queued', textSealed: null,
          replySealed: null, replyChertId: null, replyChertState: null, outcome: null, attempts: 0, notBefore: null,
        });
      }
      expect((await store.listInbound(id, ['queued'], 10)).map(m => m.chertMessageId)).toEqual(['a', 'b', 'c']);
      expect((await store.listInbound(id, ['queued'], 1)).map(m => m.chertMessageId)).toEqual(['a']);
    });

    it('records calls and merges metrics', async () => {
      const { id } = await store.createBinding();
      await store.upsertCall({
        bindingId: id, callId: 'call-1', state: 'offered', reason: null, room: 'nomi-call-1', offeredAt: new Date(),
        decidedAt: null, bridgeReadyAt: null, endedAt: null, metrics: { turns: 0 },
      });
      expect((await store.listOpenCalls()).map(c => c.callId)).toContain('call-1');
      await store.updateCall(id, 'call-1', { state: 'active', metrics: { greeting_ms: 900 } });
      const ended = await store.updateCall(id, 'call-1', { state: 'ended', endedAt: new Date(), metrics: { turns: 4 } });
      expect(ended?.metrics).toEqual({ turns: 4, greeting_ms: 900 });
      expect((await store.listOpenCalls()).map(c => c.callId)).not.toContain('call-1');
    });

    it('finds a journaled text by the Chert id of the reply sent for it', async () => {
      const { id } = await store.createBinding();
      const other = await store.createBinding();
      const base = {
        chertCreatedAt: new Date('2026-11-30T10:00:01Z'), textSealed: null, replySealed: null, replyChertState: 'pending',
        outcome: null, attempts: 0, notBefore: null,
      };
      await store.insertInbound({ ...base, bindingId: id, chertMessageId: 'm1', state: 'replied', replyChertId: 'out-1' });
      await store.insertInbound({ ...base, bindingId: id, chertMessageId: 'm2', state: 'queued', replyChertId: null, replyChertState: null });
      await store.insertInbound({ ...base, bindingId: other.id, chertMessageId: 'm9', state: 'replied', replyChertId: 'out-9' });
      expect(await store.findInboundByReply(id, 'out-1')).toMatchObject({ chertMessageId: 'm1', replyChertState: 'pending' });
      expect(await store.findInboundByReply(id, 'out-9')).toBeUndefined();
      expect(await store.findInboundByReply(id, 'nope')).toBeUndefined();
    });

    it('grants one notice of a kind per quiet window, per binding, and takes back a claim whose notice was not sent', async () => {
      const { id } = await store.createBinding();
      const other = await store.createBinding();
      const window = 30 * 60_000;
      const t0 = Date.parse('2026-11-30T10:00:00Z');
      const claim = (binding: string, kind: string, ms: number) => store.claimNotice(binding, kind, new Date(t0 + ms), new Date(t0 + ms - window));
      expect(await claim(id, 'quota', 0)).toBe(true);
      expect(await claim(id, 'quota', 60_000)).toBe(false);
      expect(await claim(id, 'quota', window - 1)).toBe(false);
      expect(await claim(id, 'busy', 60_000)).toBe(true);
      expect(await claim(other.id, 'quota', 60_000)).toBe(true);
      expect(await claim(id, 'quota', window)).toBe(true);
      expect(await claim(id, 'quota', window + 1)).toBe(false);
      await store.releaseNotice(id, 'busy', new Date(t0));
      expect(await claim(id, 'busy', 120_000)).toBe(false);
      await store.releaseNotice(id, 'busy', new Date(t0 + 60_000));
      expect(await claim(id, 'busy', 120_000)).toBe(true);
    });

    it('keeps setup sessions and finds one by its pairing digest', async () => {
      const { id } = await store.createBinding();
      const session = await store.createSetupSession(id, new Date(Date.now() + 3_600_000));
      await store.updateSetupSession(session.id, { pairingDigest: 'digest-1', pairingExpiresAt: new Date(Date.now() + 900_000) });
      expect((await store.findSetupSessionByPairing('digest-1'))?.id).toBe(session.id);
      expect(session.onboardingSealed).toBeNull();
      expect((await store.updateSetupSession(session.id, { onboardingSealed: 'sealed-trial' })).onboardingSealed).toBe('sealed-trial');
      expect((await store.getSetupSession(session.id))?.onboardingSealed).toBe('sealed-trial');
      expect((await store.updateSetupSession(session.id, { onboardingSealed: null })).onboardingSealed).toBeNull();
      // A session proves the paired phone once; the proof stays with it.
      expect(session.phoneVerifiedAt).toBeNull();
      const proven = new Date('2026-11-30T12:00:00Z');
      expect((await store.updateSetupSession(session.id, { phoneVerifiedAt: proven })).phoneVerifiedAt?.getTime()).toBe(proven.getTime());
      expect((await store.getSetupSession(session.id))?.phoneVerifiedAt?.getTime()).toBe(proven.getTime());
      expect((await store.findSetupSessionByPairing('digest-1'))?.phoneVerifiedAt?.getTime()).toBe(proven.getTime());
      await store.deleteSetupSession(session.id);
      expect(await store.getSetupSession(session.id)).toBeUndefined();
      expect(await store.getSetupSession('not-a-uuid')).toBeUndefined();
    });

    it('answers a ping', async () => {
      await expect(store.ping()).resolves.toBeUndefined();
    });

    it('tallies texts journaled since a time by state, outcome and Chert reply state', async () => {
      // Other tests in this contract journal texts too: compare before and after, not absolute counts.
      const since = new Date(Date.now() - 3_600_000);
      const key = (t: InboundTally) => `${t.state}|${t.outcome}|${t.replyChertState}`;
      const tallyMap = async () => new Map((await store.tallyInboundSince(since)).map(t => [key(t), t.count]));
      const before = await tallyMap();
      const { id } = await store.createBinding();
      const base = {
        bindingId: id, chertCreatedAt: new Date(), textSealed: null, replySealed: null, replyChertId: null, replyChertState: null, outcome: null,
        attempts: 0, notBefore: null,
      };
      await store.insertInbound({ ...base, chertMessageId: 't1', state: 'replied', replyChertId: 'r1', replyChertState: 'sent' });
      await store.insertInbound({ ...base, chertMessageId: 't2', state: 'replied', replyChertId: 'r2', replyChertState: 'sent' });
      await store.insertInbound({ ...base, chertMessageId: 't3', state: 'replied', replyChertId: 'r3', replyChertState: 'queued' });
      await store.insertInbound({ ...base, chertMessageId: 't4', state: 'failed', outcome: 'nomi_quota' });
      await store.insertInbound({ ...base, chertMessageId: 't5', state: 'reply_unknown', outcome: 'timeout' });
      const after = await tallyMap();
      const delta = (k: string) => (after.get(k) ?? 0) - (before.get(k) ?? 0);
      expect(delta('replied|null|sent')).toBe(2);
      expect(delta('replied|null|queued')).toBe(1);
      expect(delta('failed|nomi_quota|null')).toBe(1);
      expect(delta('reply_unknown|timeout|null')).toBe(1);
      for (const count of after.values()) expect(Number.isInteger(count)).toBe(true);
      expect(await store.tallyInboundSince(new Date(Date.now() + 3_600_000))).toEqual([]);
    });

    it('lists calls offered since a time, newest first, up to a limit', async () => {
      const { id } = await store.createBinding();
      // Far in the future, so these are the newest calls in the store whatever other tests recorded.
      const at = (hour: number) => new Date(Date.UTC(2099, 0, 1, hour));
      for (const [callId, hour] of [['old', 1], ['mid', 5], ['new', 9]] as const) {
        await store.upsertCall({
          bindingId: id, callId, state: 'ended', reason: 'caller_left', room: null, offeredAt: at(hour), decidedAt: null, bridgeReadyAt: null,
          endedAt: null, metrics: { turns: hour, greeting_ms: 100 * hour },
        });
      }
      const calls = await store.listCallsSince(at(3), 100);
      expect(calls.filter(c => c.bindingId === id).map(c => c.callId)).toEqual(['new', 'mid']);
      expect(calls[0]).toMatchObject({ callId: 'new', state: 'ended', reason: 'caller_left', metrics: { turns: 9, greeting_ms: 900 } });
      expect((await store.listCallsSince(at(3), 1)).map(c => c.callId)).toEqual(['new']);
      expect(await store.listCallsSince(at(10), 100)).toEqual([]);
    });
  });
}

contract('memory', async () => new MemoryStore());

let pg: TestPostgres | undefined;
const stores: PostgresStore[] = [];
beforeAll(async () => { pg = await startPostgres(); }, 60_000);
afterAll(async () => { for (const s of stores) await s.close(); await pg?.stop(); }, 30_000);

describe('postgres pool', () => {
  it('reports a dropped idle connection to its listener instead of crashing the process', async () => {
    if (!pg) throw new Error('no postgres');
    const errors: Error[] = [];
    const store = new PostgresStore(pg.url, { onError: error => errors.push(error) });
    stores.push(store);
    await store.migrate();
    await store.listBindings(['ready']);
    const killer = new PostgresStore(pg.url);
    stores.push(killer);
    await (killer as unknown as { pool: { query(sql: string): Promise<unknown> } }).pool
      .query('select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname = current_database()');
    for (let i = 0; i < 40 && errors.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
    expect(errors.length).toBeGreaterThan(0);
    await expect(store.listBindings(['ready'])).resolves.toBeInstanceOf(Array);
  });
});

describe('postgres', () => {
  it('runs when a local Postgres exists', () => {
    if (!pg) console.warn('Postgres binaries not found: the Postgres store contract is skipped');
    expect(true).toBe(true);
  });
});
contract('postgres', async () => {
  if (!pg) throw new Error('no postgres');
  const store = new PostgresStore(pg.url);
  stores.push(store);
  return store;
});
