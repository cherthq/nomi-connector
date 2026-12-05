import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { CHERT_MAX_TEXT, ChertError, type ChertControl, type SharedMessage } from '../src/chert/control.js';
import { Companions } from '../src/core/companion.js';
import { MessageLoop, recoverInterrupted, splitReply, MAX_QUEUE_AGE_MS, MAX_REPLY_PARTS, POLL_FAST_MS, type MessageLoopDeps } from '../src/core/messages.js';
import { Secrets } from '../src/core/secrets.js';
import { createLogger } from '../src/log.js';
import { NomiError, type NomiClient } from '../src/nomi/client.js';
import { Sealer } from '../src/seal.js';
import { MemoryStore } from '../src/store/memory.js';
import type { Binding } from '../src/store/types.js';

const PHONE = '+15551234567';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const LINE = '22222222-2222-4222-8222-222222222222';
const T0 = Date.parse('2026-11-30T10:00:00Z');

interface Sent { recipient: string; text: string; key: string }

function harness(options: {
  chat?: (text: string) => Promise<string>;
  send?: (sent: Sent) => Promise<{ id: string; state: string }>;
  list?: () => Promise<SharedMessage[]>;
  random?: () => number;
  typingEnabled?: boolean;
  typing?: (on: boolean, signal?: AbortSignal) => Promise<void>;
  capabilities?: (signal?: AbortSignal) => Promise<{ typing: boolean; reactions: boolean }>;
} = {}) {
  const store = new MemoryStore();
  const sealer = new Sealer(new Map([[1, randomBytes(32)]]));
  const secrets = new Secrets(store, sealer);
  const companions = new Companions();
  const logs: string[] = [];
  let now = T0;
  let list: SharedMessage[] = [];
  const sent: Sent[] = [];
  const asked: string[] = [];
  const changed: string[] = [];
  const paired: string[] = [];
  let reads = 0;
  const typing: boolean[] = [];
  const control = {
    async sharedMessageCapabilities(_key: string, _project: string, _target: unknown, signal?: AbortSignal) { return options.capabilities ? options.capabilities(signal) : { typing: options.typingEnabled ?? false, reactions: false }; },
    async setSharedTyping(_key: string, _project: string, input: { state: string }, signal?: AbortSignal) { typing.push(input.state === 'typing'); await options.typing?.(input.state === 'typing', signal); },
    async listSharedMessages() { reads += 1; return options.list ? options.list() : list; },
    async sendSharedMessage(_key: string, _project: string, input: { lineId: string; recipient: string; text: string }, key: string) {
      const entry = { recipient: input.recipient, text: input.text, key };
      if (options.send) return options.send(entry).then(r => { sent.push(entry); return r; });
      sent.push(entry);
      return { id: `out-${sent.length}`, state: 'pending' };
    },
  } as unknown as ChertControl;
  const nomi = {
    async chat(_id: string, text: string) {
      asked.push(text);
      const reply = options.chat ? await options.chat(text) : `reply to ${text}`;
      return { sentMessage: { uuid: 's', text, sent: '' }, replyMessage: { uuid: 'r', text: reply, sent: '' } };
    },
  } as unknown as NomiClient;
  const deps: MessageLoopDeps = {
    store, secrets, control, companions, log: createLogger(line => logs.push(line)),
    nomiFor: async () => ({ client: nomi, nomiId: 'nomi-1', nomiName: 'Mia' }),
    tryPair: async (_id, message) => { paired.push(message.text ?? ''); return message.text === 'PAIR42'; },
    bindingChanged: id => changed.push(id),
    now: () => now,
    random: options.random ?? (() => 0.5),
    publicOrigin: 'https://nomi.example',
  };
  async function readyBinding(state: Binding['state'] = 'ready'): Promise<Binding> {
    const binding = await store.createBinding();
    await secrets.set(binding.id, 'chert_api_key', 'ftk_' + 'a'.repeat(64));
    await secrets.set(binding.id, 'owner_phone', PHONE);
    return store.updateBinding(binding.id, {
      state, chertProjectId: PROJECT, chertLineId: LINE, ownerLast4: '4567', nomiId: 'nomi-1', nomiName: 'Mia',
      messagesSince: new Date(T0 - 60_000),
    });
  }
  const inbound = (id: string, text: string | null, atMs: number, extra: Partial<SharedMessage> = {}): SharedMessage => ({
    id, line_id: LINE, direction: 'inbound', state: 'received', masked_recipient: '•••4567', text, created_at: new Date(atMs).toISOString(), ...extra,
  });
  return {
    store, secrets, companions, deps, logs, sent, asked, changed, paired, readyBinding, inbound, typing,
    setList(items: SharedMessage[]) { list = items; },
    advance(ms: number) { now += ms; },
    get reads() { return reads; },
  };
}

describe('iMessage loop', () => {
  it('answers one text with one Nomi turn and one reply, keyed by the inbound id', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'I adopted a cat named Pepper', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect(h.asked).toEqual(['I adopted a cat named Pepper']);
    expect(h.sent).toEqual([{ recipient: PHONE, text: 'reply to I adopted a cat named Pepper', key: `nomi-reply-${binding.id}-m1` }]);
    const row = await h.store.getInbound(binding.id, 'm1');
    expect(row).toMatchObject({ state: 'replied', textSealed: null, replySealed: null, replyChertId: 'out-1' });
  });

  it('journals a phone confirmation code as skipped and never passes it to Nomi', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    const offered: string[] = [];
    h.deps.tryConfirm = async (id, message) => { offered.push(`${id}:${message.id}`); return message.text === 'CONF42'; };
    h.setList([h.inbound('m1', 'CONF42', T0), h.inbound('m2', 'hello', T0 + 1)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    await loop.pollOnce();
    expect(h.asked).toEqual(['hello']);
    expect(h.sent.map(s => s.text)).toEqual(['reply to hello']);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'skipped', outcome: 'owner_confirmed', textSealed: null });
    expect(offered).toContain(`${binding.id}:m1`);
    expect(h.logs.join('\n')).not.toContain('CONF42');
  });

  it('offers no history, photo or other phone to the confirmation check', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    const offered: string[] = [];
    h.deps.tryConfirm = async (_id, message) => { offered.push(message.id); return false; };
    h.setList([
      h.inbound('old', 'CONF42', T0 - 120_000),
      h.inbound('photo', null, T0),
      h.inbound('other', 'CONF42', T0, { masked_recipient: '•••9999' }),
    ]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(offered).toEqual([]);
  });

  it('never sends the same text to Nomi twice when Chert lists it again', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    await loop.pollOnce();
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.asked).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
  });

  it('ignores history, outbound texts, other phones and other lines', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    h.setList([
      h.inbound('old', 'before setup', T0 - 120_000),
      h.inbound('out', 'from the line', T0, { direction: 'outbound' }),
      h.inbound('other', 'someone else', T0, { masked_recipient: '•••9999' }),
      h.inbound('line', 'other line', T0, { line_id: '33333333-3333-4333-8333-333333333333' }),
    ]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.asked).toEqual([]);
  });

  it('answers in Chert order although the list is newest first', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    h.setList([h.inbound('c', 'third', T0 + 3000), h.inbound('a', 'first', T0 + 1000), h.inbound('b', 'second', T0 + 2000)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.asked).toEqual(['first', 'second', 'third']);
    expect(h.sent.map(s => s.text)).toEqual(['reply to first', 'reply to second', 'reply to third']);
  });

  it('waits when Nomi is busy, keeps order, and retries the same text once Nomi is free', async () => {
    let busy = true;
    const h = harness({ chat: async text => { if (busy && text === 'one') throw new NomiError('busy', 'NomiStillResponding', 400); return `r:${text}`; } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'one', T0), h.inbound('m2', 'two', T0 + 10)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect(h.asked).toEqual(['one']);
    expect((await h.store.getInbound(binding.id, 'm1'))?.state).toBe('queued');
    expect((await h.store.getInbound(binding.id, 'm2'))?.state).toBe('queued');
    busy = false;
    h.advance(3_000);
    await loop.drain();
    loop.stop();
    expect(h.asked).toEqual(['one', 'one', 'two']);
    expect(h.sent.map(s => s.text)).toEqual(['r:one', 'r:two']);
  });

  it('marks a lost Nomi answer uncertain, tells the person once, and never resends it', async () => {
    const h = harness({ chat: async () => { throw new NomiError('uncertain', 'NoAnswer', undefined); } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'did you get this', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    await loop.pollOnce();
    await loop.drain();
    expect(h.asked).toHaveLength(1);
    expect((await h.store.getInbound(binding.id, 'm1'))).toMatchObject({ state: 'nomi_uncertain', textSealed: null });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toMatch(/^Chert: Mia did not answer in time/);
    expect(h.sent[0]!.key).toBe(`nomi-notice-${binding.id}-m1`);
  });

  it('after a restart mid-request, treats the text as possibly taken and never sends it again', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    await h.store.insertInbound({
      bindingId: binding.id, chertMessageId: 'm1', chertCreatedAt: new Date(T0), state: 'nomi_pending',
      textSealed: h.secrets.sealBody(binding.id, 'm1', 'text', 'mid flight'), replySealed: null, replyChertId: null, replyChertState: null,
      outcome: null, attempts: 1, notBefore: null,
    });
    expect(await recoverInterrupted(h.store, h.deps.log)).toBe(1);
    h.setList([h.inbound('m1', 'mid flight', T0)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.asked).toEqual([]);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'nomi_uncertain', outcome: 'interrupted', textSealed: null });
  });

  it('retries a lost reply with the same idempotency key and asks Nomi only once', async () => {
    let failures = 2;
    const keys: string[] = [];
    const h = harness({ send: async sent => { keys.push(sent.key); if (failures-- > 0) throw new ChertError('server', 502, undefined); return { id: 'out', state: 'sent' }; } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hi', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    h.advance(2_000); await loop.drain();
    h.advance(4_000); await loop.drain();
    loop.stop();
    expect(h.asked).toHaveLength(1);
    expect(new Set(keys)).toEqual(new Set([`nomi-reply-${binding.id}-m1`]));
    expect(keys).toHaveLength(3);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'replied', replyChertState: 'sent' });
  });

  it('holds texts during a call and answers them in order when the call ends', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    const companion = h.companions.get(binding.id);
    expect(companion.beginCall('call-1')).toBe(true);
    h.setList([h.inbound('m1', 'texted during the call', T0), h.inbound('m2', 'and another', T0 + 1)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect(h.asked).toEqual([]);
    companion.endCall('call-1');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.asked).toEqual(['texted during the call', 'and another']);
    loop.stop();
  });

  it('stops for a revoked Nomi key, keeps the text, and answers it after reconnection', async () => {
    let revoked = true;
    const h = harness({ chat: async text => { if (revoked) throw new NomiError('unauthorized', 'Unauthorized', 401); return `r:${text}`; } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'still there?', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect(await h.store.getBinding(binding.id)).toMatchObject({ state: 'needs_attention', reason: 'nomi_key_invalid' });
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'queued' });
    expect(h.changed).toContain(binding.id);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text).toMatch(/Reconnect Nomi at https:\/\/nomi\.example/);
    revoked = false;
    await h.store.updateBinding(binding.id, { state: 'ready', reason: null });
    await loop.drain();
    expect(h.sent.map(s => s.text)).toContain('r:still there?');
  });

  it('reports a daily limit and a too-long text without retrying', async () => {
    const h = harness({ chat: async text => { throw new NomiError(text === 'a' ? 'quota_exhausted' : 'too_long', undefined, 400); } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'a', T0), h.inbound('m2', 'b', T0 + 1)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.asked).toEqual(['a', 'b']);
    expect((await h.store.getInbound(binding.id, 'm1'))?.outcome).toBe('nomi_quota');
    expect((await h.store.getInbound(binding.id, 'm2'))?.outcome).toBe('too_long');
    expect(h.sent.map(s => s.text)).toEqual([
      expect.stringMatching(/today's message limit/), expect.stringMatching(/too long for Nomi/),
    ]);
  });

  it('skips photos with a note, and expires texts that waited too long', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    h.setList([h.inbound('photo', null, T0, { attachments: [{ id: 'x' }] })]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect((await h.store.getInbound(binding.id, 'photo'))?.state).toBe('skipped');
    expect(h.sent[0]!.text).toMatch(/Only text reaches Mia/);
    h.setList([h.inbound('late', 'hello?', T0 + 5)]);
    h.companions.get(binding.id).beginCall('c');
    await loop.pollOnce();
    h.advance(MAX_QUEUE_AGE_MS + 10);
    h.companions.get(binding.id).endCall('c');
    await new Promise(resolve => setTimeout(resolve, 20));
    loop.stop();
    expect((await h.store.getInbound(binding.id, 'late'))?.state).toBe('expired');
    expect(h.asked).toEqual([]);
  });

  it('offers texts to pairing while the binding is in setup, and journals nothing', async () => {
    const h = harness();
    const binding = await h.readyBinding('setup');
    h.setList([h.inbound('p0', 'hello', T0), h.inbound('p1', 'PAIR42', T0 + 1)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.paired).toEqual(['hello', 'PAIR42']);
    expect(h.changed).toEqual([binding.id]);
    expect(h.asked).toEqual([]);
    expect(await h.store.getInbound(binding.id, 'p1')).toBeUndefined();
  });

  it('fails a journal row that cannot be opened instead of letting it block every later text', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    const row = { bindingId: binding.id, replyChertId: null, replyChertState: null, outcome: null, attempts: 0, notBefore: null };
    await h.store.insertInbound({ ...row, chertMessageId: 'bad-text', chertCreatedAt: new Date(T0), state: 'queued', textSealed: 'v1.broken', replySealed: null });
    await h.store.insertInbound({ ...row, chertMessageId: 'bad-reply', chertCreatedAt: new Date(T0 + 1), state: 'reply_pending', textSealed: null, replySealed: 'v1.broken' });
    h.setList([h.inbound('good', 'still here', T0 + 2)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(await h.store.getInbound(binding.id, 'bad-text')).toMatchObject({ state: 'failed', outcome: 'unreadable', textSealed: null });
    expect(await h.store.getInbound(binding.id, 'bad-reply')).toMatchObject({ state: 'failed', outcome: 'unreadable', replySealed: null });
    expect(h.asked).toEqual(['still here']);
    expect(h.sent.map(s => s.text)).toEqual(['reply to still here']);
    expect(h.logs.filter(l => l.includes('"journal_unreadable"'))).toHaveLength(2);
  });

  it('writes no credential, phone number or message text to the log', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'secret words', T0)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    const all = h.logs.join('\n');
    expect(all).not.toMatch(/ftu_|ftc_|ftk_|eyJ|sk-/);
    expect(all).not.toContain(PHONE);
    expect(all).not.toContain('secret words');
    expect(all).not.toContain('reply to');
  });
});

describe('poll cadence', () => {
  afterEach(() => { vi.useRealTimers(); });
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  it('polls fast after a text or a reply and slows down as the binding stays quiet', async () => {
    fakeTimers();
    const h = harness();
    const binding = await h.readyBinding();
    const loop = new MessageLoop(h.deps, binding);
    loop.start(2_000);
    expect(loop.pollDelayMs()).toBe(2_000);
    h.setList([h.inbound('m1', 'hi', T0)]);
    await loop.pollOnce();
    expect(loop.pollDelayMs()).toBe(POLL_FAST_MS);
    h.advance(2 * 60_000);
    expect(loop.pollDelayMs()).toBe(2_000);
    h.advance(3 * 60_000);
    expect(loop.pollDelayMs()).toBe(5_000);
    h.advance(55 * 60_000);
    expect(loop.pollDelayMs()).toBe(10_000);
    h.setList([h.inbound('m2', 'back again', T0 + 60 * 60_000)]);
    await loop.pollOnce();
    expect(loop.pollDelayMs()).toBe(POLL_FAST_MS);
    loop.stop();
  });

  it('stays fast while a setup waits for its pairing text, and is never slower than the configured interval', async () => {
    fakeTimers();
    const h = harness();
    const setup = new MessageLoop(h.deps, await h.readyBinding('setup'));
    setup.start(2_000);
    h.advance(3 * 60 * 60_000);
    expect(setup.pollDelayMs()).toBe(POLL_FAST_MS);
    setup.stop();
    const ready = new MessageLoop(h.deps, await h.readyBinding());
    ready.start(500);
    expect(ready.pollDelayMs()).toBe(500);
    await ready.pollOnce();
    h.advance(3 * 60 * 60_000);
    expect(ready.pollDelayMs()).toBe(10_000);
    ready.stop();
  });

  it('reads on its own timer, spreads the first read, and keeps reading while Nomi answers', async () => {
    fakeTimers();
    let answer!: () => void;
    const h = harness({ random: () => 0.25, chat: text => new Promise(resolve => { answer = () => resolve(`r:${text}`); }) });
    const binding = await h.readyBinding();
    const loop = new MessageLoop(h.deps, binding);
    loop.start(2_000);
    await vi.advanceTimersByTimeAsync(499);
    expect(h.reads).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.reads).toBe(2);
    h.setList([h.inbound('m1', 'first', T0)]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.reads).toBe(3);
    expect(h.asked).toEqual(['first']);
    h.setList([h.inbound('m2', 'second', T0 + 1), h.inbound('m1', 'first', T0)]);
    await vi.advanceTimersByTimeAsync(POLL_FAST_MS);
    expect(h.reads).toBe(4);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'nomi_pending' });
    expect(await h.store.getInbound(binding.id, 'm2')).toMatchObject({ state: 'queued' });
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.asked).toEqual(['first', 'second']);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sent.map(s => s.text)).toEqual(['r:first', 'r:second']);
    loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.reads).toBe(4);
  });
});

describe('gentle with Chert', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('backs off with jitter while the list read fails, and returns to the normal cadence after a success', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let failure: ChertError | undefined = new ChertError('server', 503, undefined);
    const randoms = [0.5, 0, 0.999, 0.5, 0.5, 0.5, 0.5];
    const h = harness({ random: () => randoms.shift() ?? 0.5, list: async () => { if (failure) throw failure; return []; } });
    const binding = await h.readyBinding();
    const loop = new MessageLoop(h.deps, binding);
    loop.start(2_000);
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) { await loop.pollOnce(); delays.push(loop.pollDelayMs()); }
    expect(delays).toEqual([2_000, 7_996, 12_000, 24_000, 45_000, 45_000]);
    expect(h.logs.filter(l => l.includes('"chert_read_failed"'))).toHaveLength(6);
    failure = undefined;
    await loop.pollOnce();
    expect(loop.pollDelayMs()).toBe(2_000);
    expect(h.logs.join('\n')).toMatch(/"chert_read_recovered".*"failures":6/);
    loop.stop();
  });

  it('reads a failing list a handful of times a minute instead of every tick', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = harness({ random: () => 0.5, list: async () => { throw new ChertError('rate_limited', 429, undefined); } });
    const loop = new MessageLoop(h.deps, await h.readyBinding('setup'));
    loop.start(2_000);
    await vi.advanceTimersByTimeAsync(60_000);
    // At 0.5 s, 3.5 s, 9.5 s, 21.5 s and 45.5 s: five reads, where a fast setup cadence would have made sixty.
    expect(h.reads).toBe(5);
    loop.stop();
  });

  it('waits at least as long as Chert asks with Retry-After, for the list and for a reply', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let limited = true;
    const h = harness({
      list: async () => { throw new ChertError('rate_limited', 429, undefined, 30_000); },
      send: async () => { if (limited) { limited = false; throw new ChertError('rate_limited', 429, undefined, 20_000); } return { id: 'out', state: 'pending' }; },
    });
    const binding = await h.readyBinding();
    const loop = new MessageLoop(h.deps, binding);
    loop.start(2_000);
    await loop.pollOnce();
    expect(loop.pollDelayMs()).toBe(30_000);
    loop.stop();

    const sender = new MessageLoop({ ...h.deps, control: { ...h.deps.control, listSharedMessages: async () => [h.inbound('m1', 'hi', T0)] } as unknown as typeof h.deps.control }, binding);
    await sender.pollOnce();
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'reply_pending', notBefore: new Date(T0 + 20_000) });
    sender.stop();
  });
});

describe('delivery states', () => {
  it('reads Chert\'s state of a sent reply back into the journal, and never sends again because of it', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    const text = h.inbound('m1', 'hi', T0);
    h.setList([text]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'replied', replyChertId: 'out-1', replyChertState: 'pending' });
    const outbound = (state: string) => h.inbound('out-1', 'reply to hi', T0 + 5, { direction: 'outbound', state });
    for (const [state, expected] of [['dispatching', 'dispatching'], ['unknown', 'unknown'], ['pending', 'unknown'], ['sent', 'sent']] as const) {
      h.setList([outbound(state), text]);
      await loop.pollOnce();
      expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'replied', replyChertState: expected });
    }
    expect(h.sent).toHaveLength(1);
    expect(h.asked).toHaveLength(1);
    expect(h.logs.join('\n')).toMatch(/"reply_state".*"state":"unknown"/);
  });

  it('looks a state up only when it changed, and ignores outbound texts that are not replies', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    let lookups = 0;
    const find = h.store.findInboundByReply.bind(h.store);
    h.store.findInboundByReply = async (...args) => { lookups += 1; return find(...args); };
    h.setList([h.inbound('m1', 'hi', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    h.setList([
      h.inbound('notice-x', 'Chert: a notice', T0 + 3, { direction: 'outbound', state: 'sent' }),
      h.inbound('out-1', 'reply to hi', T0 + 5, { direction: 'outbound', state: 'sent' }),
      h.inbound('m1', 'hi', T0),
    ]);
    await loop.pollOnce();
    await loop.pollOnce();
    await loop.pollOnce();
    expect(lookups).toBe(2);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ replyChertState: 'sent' });
    expect(h.sent).toHaveLength(1);
  });
});

describe('connector notices', () => {
  it('sends one notice of a kind per binding in 30 minutes, and records later cases without a text', async () => {
    const h = harness({ chat: async () => { throw new NomiError('quota_exhausted', 'LimitExceeded', 400); } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'one', T0), h.inbound('m2', 'two', T0 + 1)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    h.advance(29 * 60_000);
    h.setList([h.inbound('m3', 'three', T0 + 29 * 60_000)]);
    await loop.pollOnce();
    expect(h.asked).toEqual(['one', 'two', 'three']);
    for (const id of ['m1', 'm2', 'm3']) expect(await h.store.getInbound(binding.id, id)).toMatchObject({ state: 'failed', outcome: 'nomi_quota' });
    expect(h.sent.map(s => s.key)).toEqual([`nomi-notice-${binding.id}-m1`]);
    expect(h.logs.filter(l => l.includes('"notice_held"'))).toHaveLength(2);
    expect(h.logs.join('\n')).toMatch(/"notice_held".*"kind":"quota"/);

    h.advance(60_001);
    h.setList([h.inbound('m4', 'four', T0 + 30 * 60_000 + 1)]);
    await loop.pollOnce();
    expect(h.sent.map(s => s.key)).toEqual([`nomi-notice-${binding.id}-m1`, `nomi-notice-${binding.id}-m4`]);
    expect(h.sent[1]!.text).toMatch(/^Chert: .*today's message limit/);
  });

  it('keeps kinds apart: a different kind of trouble still gets its own notice', async () => {
    const h = harness({ chat: async text => { throw new NomiError(text === 'long' ? 'too_long' : 'no_reply', undefined, 400); } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'a', T0), h.inbound('m2', 'long', T0 + 1), h.inbound('m3', 'b', T0 + 2), h.inbound('m4', 'long', T0 + 3)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.sent.map(s => s.key)).toEqual([`nomi-notice-${binding.id}-m1`, `nomi-notice-${binding.id}-m2`]);
    expect(h.sent.map(s => s.text)).toEqual([expect.stringMatching(/did not answer in time/), expect.stringMatching(/too long for Nomi/)]);
  });

  it('lets the next case notify when Chert refused the notice', async () => {
    let refuse = true;
    const h = harness({
      chat: async () => { throw new NomiError('quota_exhausted', 'LimitExceeded', 400); },
      send: async () => { if (refuse) { refuse = false; throw new ChertError('rate_limited', 429, undefined); } return { id: 'n', state: 'pending' }; },
    });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'one', T0), h.inbound('m2', 'two', T0 + 1)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    expect(h.sent.map(s => s.key)).toEqual([`nomi-notice-${binding.id}-m2`]);
  });
});

/** Sentences of ten tagged words, so a word cut in two would not match any word of the original. */
function prose(sentences: number, tag: string): string {
  return Array.from({ length: sentences }, (_, s) => `${Array.from({ length: 10 }, (_, w) => `${tag}${s}w${w}`).join(' ')}.`).join(' ');
}

describe('long replies', () => {
  it('keeps a reply within Chert\'s limit as it is', () => {
    expect(splitReply('short reply')).toEqual(['short reply']);
    const exact = `${'a'.repeat(CHERT_MAX_TEXT - 1)}.`;
    expect(splitReply(exact)).toEqual([exact]);
  });

  it('splits at paragraph breaks first, then at sentence ends', () => {
    const paragraphs = [prose(40, 'a'), prose(40, 'b'), prose(40, 'c')];
    expect(paragraphs.every(p => p.length > 2000 && p.length < CHERT_MAX_TEXT)).toBe(true);
    expect(splitReply(paragraphs.join('\n\n'))).toEqual(paragraphs);

    const flat = prose(130, 'd');
    expect(flat.length).toBeGreaterThan(2 * CHERT_MAX_TEXT);
    const parts = splitReply(flat);
    expect(parts).toHaveLength(3);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(CHERT_MAX_TEXT);
      expect(part.endsWith('.')).toBe(true);
    }
    expect(parts.join(' ')).toBe(flat);
  });

  it('never cuts a word, and ends a reply too long for three texts at a word with a mark', () => {
    const original = prose(300, 'e');
    const words = new Set(original.split(' ').map(w => w.replace(/\.$/, '')));
    const parts = splitReply(original);
    expect(parts).toHaveLength(MAX_REPLY_PARTS);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(CHERT_MAX_TEXT);
      for (const word of part.replace(/…$/, '').split(' ')) expect(words.has(word.replace(/\.$/, ''))).toBe(true);
    }
    expect(parts[2]!.endsWith('…')).toBe(true);
  });

  it('cuts text without spaces at the limit but never inside a surrogate pair', () => {
    const text = `${'x'.repeat(CHERT_MAX_TEXT - 1)}\u{1F600}${'y'.repeat(10)}`;
    const parts = splitReply(text);
    expect(parts).toEqual(['x'.repeat(CHERT_MAX_TEXT - 1), `\u{1F600}${'y'.repeat(10)}`]);
  });

  it('sends a long Nomi reply as up to three texts in order, with keys derived from the reply key', async () => {
    const paragraphs = [prose(40, 'a'), prose(40, 'b'), prose(40, 'c')];
    const h = harness({ chat: async () => paragraphs.join('\n\n') });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'tell me everything', T0)]);
    await new MessageLoop(h.deps, binding).pollOnce();
    const base = `nomi-reply-${binding.id}-m1`;
    expect(h.sent).toEqual(paragraphs.map((text, i) => ({ recipient: PHONE, text, key: `${base}-${i + 1}` })));
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'replied', replySealed: null, replyChertId: 'out-3' });
  });

  it('retries a lost part with the same keys, in order, and asks Nomi only once', async () => {
    const paragraphs = [prose(40, 'a'), prose(40, 'b')];
    const keys: string[] = [];
    let failSecond = true;
    const h = harness({
      chat: async () => paragraphs.join('\n\n'),
      send: async sent => {
        keys.push(sent.key);
        if (failSecond && sent.key.endsWith('-2')) { failSecond = false; throw new ChertError('network', undefined, undefined); }
        return { id: `id${sent.key.slice(-2)}`, state: 'pending' };
      },
    });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'go on', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'reply_pending', attempts: 1 });
    h.advance(2_000);
    await loop.drain();
    loop.stop();
    const base = `nomi-reply-${binding.id}-m1`;
    expect(keys).toEqual([`${base}-1`, `${base}-2`, `${base}-1`, `${base}-2`]);
    expect(h.asked).toHaveLength(1);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'replied', replyChertId: 'id-2' });
  });
});

describe('failures nobody awaits', () => {
  it('logs a store failure in a drain that a call ending starts, instead of an unhandled rejection', async () => {
    const h = harness();
    const binding = await h.readyBinding();
    const loop = new MessageLoop(h.deps, binding);
    const companion = h.companions.get(binding.id);
    companion.beginCall('call-x');
    h.store.getBinding = async () => { throw new Error('pool timeout'); };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      companion.endCall('call-x');
      await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
      process.off('unhandledRejection', onRejection);
      loop.stop();
    }
    expect(rejections).toEqual([]);
    expect(h.logs.some(line => line.includes('"event":"drain_failed"'))).toBe(true);
  });
});


describe('typing around a text answer', () => {
  afterEach(() => vi.useRealTimers());

  it('starts only during active preparation and stops when the reply is submitted', async () => {
    vi.useFakeTimers();
    let finish!: (text: string) => void;
    const reply = new Promise<string>(resolve => { finish = resolve; });
    const h = harness({ typingEnabled: true, chat: async () => reply });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    const pending = loop.pollOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.typing).toEqual([true]);
    finish('reply');
    await pending;
    await loop.stop();
    expect(h.typing).toEqual([true, false]);
    expect(h.asked).toEqual(['hello']);
    expect(h.sent).toHaveLength(1);
  });

  it('does not type for a text waiting behind a call or an unqualified line', async () => {
    const h = harness({ typingEnabled: true });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    h.companions.get(binding.id).beginCall('call');
    await loop.pollOnce();
    expect(h.typing).toEqual([]);
    expect(h.asked).toEqual([]);
    await loop.stop();
    const unqualified = harness();
    const ready = await unqualified.readyBinding();
    unqualified.setList([unqualified.inbound('m1', 'hello', T0)]);
    const other = new MessageLoop(unqualified.deps, ready);
    await other.pollOnce();
    await other.stop();
    expect(unqualified.typing).toEqual([]);
    expect(unqualified.sent).toHaveLength(1);
  });

  it('stops on Nomi failure without changing the retry journal', async () => {
    vi.useFakeTimers();
    let fail!: (error: Error) => void;
    const answer = new Promise<string>((_resolve, reject) => { fail = reject; });
    const h = harness({ typingEnabled: true, chat: async () => answer });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    const pending = loop.pollOnce();
    await vi.advanceTimersByTimeAsync(0);
    fail(new NomiError('busy', 'NomiStillResponding', 409));
    await pending;
    await loop.stop();
    expect(h.typing).toEqual([true, false]);
    expect(await h.store.getInbound(binding.id, 'm1')).toMatchObject({ state: 'queued', attempts: 1 });
  });

  it('a stalled typing call does not hold or duplicate the text reply', async () => {
    vi.useFakeTimers();
    let finish!: (text: string) => void;
    const reply = new Promise<string>(resolve => { finish = resolve; });
    const h = harness({ typingEnabled: true, chat: async () => reply, typing: async on => { if (on) await new Promise(() => {}); } });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    const pending = loop.pollOnce();
    await vi.advanceTimersByTimeAsync(0);
    finish('reply');
    await pending;
    expect(h.sent).toHaveLength(1);
    expect(h.asked).toEqual(['hello']);
    const stopped = loop.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    await stopped;
    expect(h.typing).toEqual([true, false]);
  });

  it('never starts typing if capability lookup completes after the reply', async () => {
    vi.useFakeTimers();
    let qualify!: (value: { typing: boolean; reactions: boolean }) => void;
    const capability = new Promise<{ typing: boolean; reactions: boolean }>(resolve => { qualify = resolve; });
    const h = harness({ capabilities: async () => capability });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    await loop.pollOnce();
    qualify({ typing: true, reactions: true });
    await loop.stop();
    expect(h.typing).toEqual([]);
    expect(h.sent).toHaveLength(1);
  });

  it('disconnect cleanup stops typing before a late Nomi completion', async () => {
    vi.useFakeTimers();
    let finish!: (text: string) => void;
    const reply = new Promise<string>(resolve => { finish = resolve; });
    const h = harness({ typingEnabled: true, chat: async () => reply });
    const binding = await h.readyBinding();
    h.setList([h.inbound('m1', 'hello', T0)]);
    const loop = new MessageLoop(h.deps, binding);
    const pending = loop.pollOnce();
    await vi.advanceTimersByTimeAsync(0);
    await h.store.updateBinding(binding.id, { state: 'disconnected' });
    await loop.stop();
    expect(h.typing).toEqual([true, false]);
    finish('reply');
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.typing).toEqual([true, false]);
    expect(h.sent).toHaveLength(0);
  });
});
