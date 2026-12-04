import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChertError, type CallReadiness } from '../src/chert/control.js';
import type { RelayScope } from '../src/chert/protocol.js';
import { LineHolder, type LineHolderDeps, type NomiLink } from '../src/core/calls.js';
import { Companions } from '../src/core/companion.js';
import { NomiError, type NomiErrorKind } from '../src/nomi/client.js';
import { MemoryStore } from '../src/store/memory.js';
import type { AttentionReason, Binding, SecretName } from '../src/store/types.js';
import type { CallRooms, RoomGrant } from '../src/voice/room.js';
import type { VoiceCall, VoiceCallSpec, VoiceRunner } from '../src/voice/session.js';
import {
  CONNECTION_CREDENTIAL, FakeRelay, OWNER_PHONE, SENSITIVE, STRANGER_PHONE, cancel, captureLogger, eventually, lifecycle, offer, receipt, testScope,
} from './helpers/relay.js';

class FakeRooms implements CallRooms {
  readonly livekitUrl = 'wss://livekit.example';
  readonly created: string[] = [];
  readonly deleted: string[] = [];
  createDelayMs = 0;

  async createRoom(callId: string): Promise<string> {
    if (this.createDelayMs) await new Promise(resolve => setTimeout(resolve, this.createDelayMs));
    const name = `nomi-${callId.toLowerCase()}`;
    this.created.push(name);
    return name;
  }

  async agentGrant(room: string, resourceExpiresAt: number): Promise<RoomGrant> {
    return { identity: `nomi-agent-${room.slice(-8)}`, token: `eyJagent.${room}.sig`, expiresAt: resourceExpiresAt };
  }

  async bridgeGrant(_room: string, callId: string, resourceExpiresAt: number): Promise<RoomGrant> {
    return { identity: `chert-bridge-${callId}`, token: `eyJbridge.${callId}.sig`, expiresAt: Math.min(resourceExpiresAt, Date.now() + 7_200_000) };
  }

  async deleteRoom(room: string): Promise<void> {
    this.deleted.push(room);
  }
}

class FakeVoiceCall implements VoiceCall {
  readonly joined: Promise<void>;
  readonly ended: Promise<string>;
  greeted = 0;
  readonly notices: string[] = [];
  endedWith: string | undefined;
  bridge = false;
  private resolveJoined!: () => void;
  private resolveEnded!: (reason: string) => void;

  constructor(readonly spec: VoiceCallSpec, join: 'now' | 'never') {
    this.joined = new Promise(resolve => { this.resolveJoined = resolve; });
    this.ended = new Promise(resolve => { this.resolveEnded = resolve; });
    if (join === 'now') setTimeout(() => this.resolveJoined(), 5);
  }

  greet(): void { this.greeted += 1; }
  notice(line: string): void { this.notices.push(line); }
  bridgeSeen(): boolean { return this.bridge; }
  metrics(): Record<string, number> { return { turns: 2, greeting_ms: 700 }; }

  async end(reason: string): Promise<void> {
    this.endedWith ??= reason;
    this.resolveEnded(reason);
  }

  /** The bridge left the room: the voice ends on its own. */
  bridgeLeft(): void {
    this.endedWith ??= 'bridge_left';
    this.resolveEnded('bridge_left');
  }
}

class FakeVoice implements VoiceRunner {
  readonly calls: FakeVoiceCall[] = [];
  join: 'now' | 'never' = 'now';
  async prewarm(): Promise<void> {}
  start(spec: VoiceCallSpec): VoiceCall {
    const call = new FakeVoiceCall(spec, this.join);
    this.calls.push(call);
    return call;
  }
}

interface Harness {
  holder: LineHolder;
  store: MemoryStore;
  binding: Binding;
  rooms: FakeRooms;
  voice: FakeVoice;
  companions: Companions;
  readiness: CallReadiness[];
  /** The credential each readiness read used. */
  readinessTokens: string[];
  secrets: Map<SecretName, string>;
  chats: string[];
  /** The next Nomi answer fails with this kind. */
  nomi: { failWith?: NomiErrorKind };
  /** The Nomi's profile: its gender, how many times it was read, and a read that waits or fails. */
  profile: { gender?: string; reads: number; hold?: Promise<void>; failWith?: NomiErrorKind };
  attention: AttentionReason[];
  log: ReturnType<typeof captureLogger>;
  deps: LineHolderDeps;
}

const LOGIN = `ftu_${'L'.repeat(43)}`;
const API_KEY = `ftk_${'K'.repeat(64)}`;

describe('line holder', () => {
  let relay: FakeRelay;
  let h: Harness;
  let scope: RelayScope;

  beforeEach(async () => {
    relay = await FakeRelay.start();
    scope = testScope(3);
    h = await harness(relay, scope);
  });

  afterEach(async () => {
    await h.holder.stop();
    await relay.close();
    for (const line of h.log.lines) expect(line).not.toMatch(SENSITIVE);
  });

  async function connected(generation = 4) {
    await h.holder.start();
    const socket = await relay.connection(0);
    const live = { ...scope, connection_generation: generation };
    relay.welcome(socket, live);
    await eventually(() => h.holder.status().relay === 'active');
    return { socket, live };
  }

  async function accepted() {
    const { socket, live } = await connected();
    const call = offer(live);
    relay.send(socket, call);
    const decision = await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === call.call_id);
    expect(decision.action).toBe('accept');
    return { socket, live, call, decision };
  }

  it.each([-86_400_000, 86_400_000])('accepts a fresh server offer with a host skew of %i ms and uses the latest saved voice', async skew => {
    h.deps.options = { ...h.deps.options, clock: { wall: () => Date.now() + skew, mono: () => performance.now() } };
    h.holder = new LineHolder(h.deps);
    await h.store.updateBinding(h.binding.id, { voiceChoice: 'ash' });
    await accepted();
    expect(h.voice.calls[0]!.spec.voiceChoice).toBe('ash');
  });

  it('accepts the owner once the agent is in the room, before the preparation deadline', async () => {
    const { call, decision } = await accepted();
    expect(Date.now()).toBeLessThan(call.prepare_deadline_at);
    const room = `nomi-${call.call_id.toLowerCase()}`;
    expect(decision).toMatchObject({
      call_id: call.call_id, request_id: call.request_id, connection_generation: 4, livekit_url: 'wss://livekit.example',
      participant_token: `eyJbridge.${call.call_id}.sig`, remote_participant_identity: `nomi-agent-${room.slice(-8)}`,
    });
    expect(decision.session_expires_at as number).toBeLessThanOrEqual(call.resource_expires_at);
    expect(h.rooms.created).toEqual([room]);
    expect(h.voice.calls[0]!.spec).toMatchObject({ bridgeIdentity: `chert-bridge-${call.call_id}`, agentToken: `eyJagent.${room}.sig` });
    expect(h.voice.calls[0]!.spec.greeting).toBe('Hi, this is Ava on the Chert line. Go ahead.');
    expect(h.companions.get(h.binding.id).activeCall).toBe(call.call_id);
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.state === 'accepted');
    expect((await h.store.getCall(h.binding.id, call.call_id))?.room).toBe(room);
  });

  it('declines a caller who is not the owner, without a room', async () => {
    const { socket, live } = await connected();
    const call = offer(live, { from: { type: 'phone_number', value: STRANGER_PHONE } });
    relay.send(socket, call);
    const decision = await relay.frame(socket, f => f.type === 'call.decision');
    expect(decision).toMatchObject({ action: 'decline', reason: 'forbidden', call_id: call.call_id });
    expect(h.rooms.created).toEqual([]);
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.reason === 'forbidden');
  });

  it('declines a caller without a number, and an email caller', async () => {
    const { socket, live } = await connected();
    const unknown = offer(live, { from: null });
    const email = offer(live, { from: { type: 'email', value: 'owner@example.com' } });
    relay.send(socket, unknown);
    relay.send(socket, email);
    for (const call of [unknown, email]) {
      expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === call.call_id)).toMatchObject({ action: 'decline', reason: 'forbidden' });
    }
    expect(h.rooms.created).toEqual([]);
  });

  it('declines while the companion is on another call', async () => {
    const { socket, live } = await connected();
    h.companions.get(h.binding.id).beginCall('another-call');
    const call = offer(live);
    relay.send(socket, call);
    expect(await relay.frame(socket, f => f.type === 'call.decision')).toMatchObject({ action: 'decline', reason: 'agent_capacity_exhausted' });
    expect(h.rooms.created).toEqual([]);
  });

  it('declines a second call while one is in progress, and leaves the first alone', async () => {
    const { socket, live, call } = await accepted();
    const second = offer(live);
    relay.send(socket, second);
    expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === second.call_id)).toMatchObject({ reason: 'agent_capacity_exhausted' });
    expect(h.holder.status().call).toMatchObject({ callId: call.call_id });
  });

  it('declines with preparation_failed and removes the room when the agent does not join in time', async () => {
    const { socket, live } = await connected();
    h.voice.join = 'never';
    const now = Date.now();
    // A 1.5 s preparation window: long enough that a busy test machine's event loop cannot make the decline late, short
    // enough that waiting for an agent that never joins stays quick.
    // remaining_ms stays under the window: the offer stamps its own sent_at a moment after `now`, and a remaining time
    // longer than deadline minus sent_at is an invalid deadline, which the holder rightly declines as such.
    const call = offer(live, { deadline_at: now + 2500, prepare_deadline_at: now + 1500, remaining_ms: 2000 });
    relay.send(socket, call);
    const decision = await relay.frame(socket, f => f.type === 'call.decision');
    expect(decision).toMatchObject({ action: 'decline', reason: 'preparation_failed' });
    expect(Date.now()).toBeLessThan(call.prepare_deadline_at);
    await eventually(() => h.rooms.deleted.includes(`nomi-${call.call_id.toLowerCase()}`));
    expect(h.voice.calls[0]!.endedWith).toBe('preparation_failed');
    expect(h.companions.get(h.binding.id).activeCall).toBeNull();
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.state === 'declined');
  });

  it('removes a room whose creation finished after the preparation gave up', async () => {
    const { socket, live } = await connected();
    h.rooms.createDelayMs = 900;
    const now = Date.now();
    const call = offer(live, { deadline_at: now + 1600, prepare_deadline_at: now + 600, remaining_ms: 1600 });
    relay.send(socket, call);
    expect(await relay.frame(socket, f => f.type === 'call.decision')).toMatchObject({ reason: 'preparation_failed' });
    await eventually(() => h.rooms.deleted.includes(`nomi-${call.call_id.toLowerCase()}`));
  });

  it('declines with terminal when the caller cancels during preparation', async () => {
    const { socket, live } = await connected();
    h.voice.join = 'never';
    const call = offer(live);
    relay.send(socket, call);
    await eventually(() => h.voice.calls.length === 1);
    relay.send(socket, cancel(call, live));
    expect(await relay.frame(socket, f => f.type === 'call.decision')).toMatchObject({ action: 'decline', reason: 'terminal' });
    await eventually(() => h.rooms.deleted.length === 1);
  });

  it('greets once Chert reports bridge_ready, not before', async () => {
    h.readiness.push('waiting', 'waiting', 'ready');
    const { call } = await accepted();
    const voice = h.voice.calls[0]!;
    expect(voice.greeted).toBe(0);
    await eventually(() => voice.greeted === 1);
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.bridgeReadyAt instanceof Date);
    expect((await h.store.getCall(h.binding.id, call.call_id))?.state).toBe('active');
  });

  it('ends the call on lifecycle ended: voice, room, companion and record', async () => {
    const { socket, live, call } = await accepted();
    relay.send(socket, lifecycle(call, live, 'started', 1));
    relay.send(socket, lifecycle(call, live, 'ended', 2));
    await relay.frame(socket, f => f.type === 'lifecycle.ack' && f.cursor === 2);
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.state === 'ended');
    const saved = await h.store.getCall(h.binding.id, call.call_id);
    expect(saved).toMatchObject({ reason: 'lifecycle_ended', metrics: { turns: 2, greeting_ms: 700 } });
    expect(saved?.endedAt).toBeInstanceOf(Date);
    expect(h.voice.calls[0]!.endedWith).toBe('lifecycle_ended');
    expect(h.rooms.deleted).toEqual([`nomi-${call.call_id.toLowerCase()}`]);
    expect(h.companions.get(h.binding.id).activeCall).toBeNull();
    expect(h.holder.status().call).toBeNull();
  });

  it('warns once, before the call runs out of time, only once the call was greeted', async () => {
    h.deps.options = { ...h.deps.options, expiryWarningMs: 4800 };
    h.holder = new LineHolder(h.deps);
    h.readiness.push('ready');
    const { socket, live } = await connected();
    const now = Date.now();
    const call = offer(live, { resource_expires_at: now + 5200 });
    relay.send(socket, call);
    expect(await relay.frame(socket, f => f.type === 'call.decision')).toMatchObject({ action: 'accept' });
    const voice = h.voice.calls[0]!;
    await eventually(() => voice.greeted === 1);
    expect(voice.notices).toEqual([]);
    await eventually(() => voice.notices.length === 1);
    expect(voice.notices).toEqual(['We are almost out of time on this call.']);
    expect(Date.now()).toBeGreaterThanOrEqual(now + 5200 - 4800 - 300);
  });

  it('never warns a call that was not greeted, or one that already ended', async () => {
    h.deps.options = { ...h.deps.options, expiryWarningMs: 4800 };
    h.holder = new LineHolder(h.deps);
    const { socket, live } = await connected();
    // Never ready: no greeting, so no warning.
    const silent = offer(live, { resource_expires_at: Date.now() + 5200 });
    relay.send(socket, silent);
    expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === silent.call_id)).toMatchObject({ action: 'accept' });
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(h.voice.calls[0]!.greeted).toBe(0);
    expect(h.voice.calls[0]!.notices).toEqual([]);
    relay.send(socket, lifecycle(silent, live, 'ended', 1));
    await eventually(() => h.holder.status().call === null);
    // Greeted, then ended before the warning was due.
    h.readiness.push('ready');
    const ended = offer(live, { resource_expires_at: Date.now() + 5500 });
    relay.send(socket, ended);
    expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === ended.call_id)).toMatchObject({ action: 'accept' });
    await eventually(() => h.voice.calls[1]!.greeted === 1);
    relay.send(socket, lifecycle(ended, live, 'ended', 2));
    await eventually(() => h.holder.status().call === null);
    await new Promise(resolve => setTimeout(resolve, 800));
    expect(h.voice.calls[1]!.notices).toEqual([]);
  });

  it('ends the call when the bridge leaves the room', async () => {
    const { call } = await accepted();
    h.voice.calls[0]!.bridgeLeft();
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.reason === 'bridge_left');
    expect(h.rooms.deleted).toHaveLength(1);
    expect(h.companions.get(h.binding.id).activeCall).toBeNull();
  });

  it('ends the call when Chert declines the accept at commit', async () => {
    const { socket, live, call } = await accepted();
    relay.send(socket, receipt(call, live, 'decline'));
    await eventually(async () => (await h.store.getCall(h.binding.id, call.call_id))?.state === 'failed');
  });

  it('never lets a late frame of an ended call touch the next call', async () => {
    const { socket, live, call: first } = await accepted();
    relay.send(socket, lifecycle(first, live, 'ended', 1));
    await eventually(() => h.holder.status().call === null);
    const second = offer(live);
    relay.send(socket, second);
    expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === second.call_id)).toMatchObject({ action: 'accept' });
    // Late frames for the first call, and one for another request of the second call's id.
    relay.send(socket, lifecycle(first, live, 'ended', 2));
    relay.send(socket, lifecycle(first, live, 'failed', 3));
    relay.send(socket, cancel(first, live));
    relay.send(socket, receipt(first, live, 'decline'));
    relay.send(socket, lifecycle({ ...second, request_id: 'other-request' }, live, 'ended', 4));
    await relay.frame(socket, f => f.type === 'lifecycle.ack' && f.cursor === 4);
    await relay.frame(socket, f => f.type === 'cancel.ack');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.holder.status().call).toMatchObject({ callId: second.call_id });
    expect(h.companions.get(h.binding.id).activeCall).toBe(second.call_id);
    expect(h.voice.calls[1]!.endedWith).toBeUndefined();
    // A late offer of the first call is answered as over.
    relay.send(socket, { ...first, message_id: 'again-1' });
    expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === first.call_id && f.reason === 'terminal')).toBeTruthy();
  });

  it('answers a redelivered offer on a new connection with the same accept', async () => {
    const { socket, call } = await accepted();
    socket.socket.terminate();
    const next = await relay.connection(1);
    const live = { ...scope, connection_generation: 5 };
    relay.welcome(next, live);
    await eventually(() => h.holder.status().relay === 'active');
    relay.send(next, { ...call, ...live, message_id: 'redelivered' });
    const again = await relay.frame(next, f => f.type === 'call.decision');
    expect(again).toMatchObject({ action: 'accept', connection_generation: 5, participant_token: `eyJbridge.${call.call_id}.sig` });
    expect(h.rooms.created).toHaveLength(1);
  });

  it('sends each caller turn to Nomi once, through the companion queue', async () => {
    await accepted();
    const spec = h.voice.calls[0]!.spec;
    const order: string[] = [];
    const text = h.companions.get(h.binding.id).run(async () => { order.push('text'); await new Promise(resolve => setTimeout(resolve, 30)); });
    const turn = spec.reply('how are you').then(reply => { order.push('turn'); return reply; });
    await expect(turn).resolves.toBe('Nomi says hi');
    await text;
    expect(order).toEqual(['text', 'turn']);
    expect(h.chats).toEqual(['how are you']);
  });

  it('speaks in a voice that suits the companion, reading its profile once per binding', async () => {
    h.profile.gender = 'Male';
    const { socket, live, call } = await accepted();
    expect(h.voice.calls[0]!.spec.companionGender).toBe('Male');
    relay.send(socket, lifecycle(call, live, 'ended', 1));
    await eventually(() => h.holder.status().call === null);
    const second = offer(live);
    relay.send(socket, second);
    expect(await relay.frame(socket, f => f.type === 'call.decision' && f.call_id === second.call_id)).toMatchObject({ action: 'accept' });
    expect(h.voice.calls[1]!.spec.companionGender).toBe('Male');
    expect(h.profile.reads).toBe(1);
  });

  it('never waits for the profile: a call before it is known speaks in the default voice', async () => {
    let release!: () => void;
    h.profile.hold = new Promise(resolve => { release = resolve; });
    const { call } = await accepted();
    expect(h.voice.calls[0]!.spec.companionGender).toBeUndefined();
    expect(h.holder.status().call).toMatchObject({ callId: call.call_id });
    release();
  });

  it('reads the profile again once it has aged', async () => {
    await h.holder.stop();
    h = await harness(relay, scope, h.store, h.binding);
    h.deps.options = { ...h.deps.options, profileTtlMs: 0 };
    h.holder = new LineHolder(h.deps);
    const { socket, live, call } = await accepted();
    relay.send(socket, lifecycle(call, live, 'ended', 1));
    await eventually(() => h.holder.status().call === null);
    relay.send(socket, offer(live));
    await eventually(() => h.voice.calls.length === 2);
    await eventually(() => h.profile.reads >= 2);
  });

  it('keeps the default voice and leaves the binding alone when the profile cannot be read', async () => {
    h.profile.failWith = 'not_found';
    await accepted();
    expect(h.voice.calls[0]!.spec.companionGender).toBeUndefined();
    await eventually(() => h.log.lines.some(line => line.includes('nomi_profile_unavailable')));
    expect(h.attention).toEqual([]);
  });

  it('reports an invalid Nomi key from a call turn', async () => {
    await accepted();
    h.nomi.failWith = 'unauthorized';
    await expect(h.voice.calls[0]!.spec.reply('hello')).rejects.toBeInstanceOf(NomiError);
    expect(h.attention).toContain('nomi_key_invalid');
  });

  it('closes the socket at once on stop and ends the call', async () => {
    const { socket, call } = await accepted();
    await h.holder.stop();
    await socket.closed;
    expect(h.holder.status()).toEqual({ relay: 'stopped', call: null });
    expect((await h.store.getCall(h.binding.id, call.call_id))?.reason).toBe('connector_stopped');
    expect(h.rooms.deleted).toHaveLength(1);
  });

  it('marks a ready binding as line taken when welcomed as draining, and keeps it ready so texts go on', async () => {
    await h.holder.start();
    const socket = await relay.connection(0);
    relay.welcome(socket, { ...scope, connection_generation: 4 }, 'draining');
    await eventually(() => h.attention.includes('line_taken'));
    expect(await h.store.getBinding(h.binding.id)).toMatchObject({ state: 'ready', reason: 'line_taken' });
  });

  it('does not overwrite a disconnected binding when the credential is refused', async () => {
    relay.refuseWith = 401;
    await h.store.updateBinding(h.binding.id, { state: 'disconnected' });
    await h.holder.start();
    await eventually(() => h.attention.includes('line_taken'));
    expect((await h.store.getBinding(h.binding.id))?.state).toBe('disconnected');
  });

  it('reports a refused sign-in on the readiness read and still greets once the bridge is in the room', async () => {
    h.readiness.push('refused' as CallReadiness);
    await accepted();
    await eventually(() => h.attention.includes('chert_login_expired'));
    expect(h.voice.calls[0]!.greeted).toBe(0);
    h.voice.calls[0]!.bridge = true;
    await eventually(() => h.voice.calls[0]!.greeted === 1);
  });

  it('reports a refused API key on the readiness read as the key, not the sign-in', async () => {
    h.secrets.set('chert_api_key', API_KEY);
    h.readiness.push('refused' as CallReadiness);
    await accepted();
    await eventually(() => h.attention.includes('chert_key_invalid'));
    expect(h.attention).not.toContain('chert_login_expired');
  });

  it('reads readiness with the project API key, which does not run out, before the sign-in credential', async () => {
    h.secrets.set('chert_api_key', API_KEY);
    h.readiness.push('ready');
    await accepted();
    await eventually(() => h.voice.calls[0]!.greeted === 1);
    expect(h.readinessTokens[0]).toBe(API_KEY);
  });

  it('closes calls an earlier process left open', async () => {
    await h.holder.stop();
    await h.store.upsertCall({
      bindingId: h.binding.id, callId: 'left-open', state: 'active', reason: null, room: 'nomi-left-open', offeredAt: new Date(),
      decidedAt: new Date(), bridgeReadyAt: null, endedAt: null, metrics: {},
    });
    h = await harness(relay, scope, h.store, h.binding);
    await h.holder.start();
    expect(h.rooms.deleted).toContain('nomi-left-open');
    expect(await h.store.getCall(h.binding.id, 'left-open')).toMatchObject({ state: 'failed', reason: 'connector_restarted' });
  });

  it('logs no credential, token or phone number', async () => {
    const { socket, live, call } = await accepted();
    relay.send(socket, offer(live, { from: { type: 'phone_number', value: STRANGER_PHONE } }));
    relay.send(socket, lifecycle(call, live, 'ended', 1));
    await eventually(() => h.holder.status().call === null);
    expect(h.log.lines.some(line => line.includes('call_accepted'))).toBe(true);
    for (const line of h.log.lines) expect(line).not.toMatch(SENSITIVE);
  });
});

async function harness(relay: FakeRelay, scope: RelayScope, existing?: MemoryStore, existingBinding?: Binding): Promise<Harness> {
  const store = existing ?? new MemoryStore();
  const binding = existingBinding ?? await store.updateBinding((await store.createBinding()).id, {
    state: 'ready', chertProjectId: scope.project_id, chertLineId: scope.line_id, nomiId: 'nomi-1', nomiName: 'Ava',
    connectorBindingId: scope.binding_id, connectorScope: { ...scope },
  });
  const secrets = new Map<SecretName, string>([['connector_connection', CONNECTION_CREDENTIAL], ['owner_phone', OWNER_PHONE], ['chert_login', LOGIN]]);
  const readiness: CallReadiness[] = [];
  const readinessTokens: string[] = [];
  const chats: string[] = [];
  const nomi: { failWith?: NomiErrorKind } = {};
  const profile: Harness['profile'] = { gender: 'Female', reads: 0 };
  const attention: AttentionReason[] = [];
  const rooms = new FakeRooms();
  const voice = new FakeVoice();
  const companions = new Companions();
  const log = captureLogger();
  const link: NomiLink = {
    nomiId: 'nomi-1', nomiName: 'Ava',
    client: {
      chat: async (_id: string, text: string) => {
        if (nomi.failWith) throw new NomiError(nomi.failWith, undefined, 401);
        chats.push(text);
        return { sentMessage: { uuid: 's', text, sent: 'now' }, replyMessage: { uuid: 'r', text: 'Nomi says hi', sent: 'now' } };
      },
      getNomi: async (id: string) => {
        profile.reads += 1;
        await profile.hold;
        if (profile.failWith) throw new NomiError(profile.failWith, undefined, 404);
        return { uuid: id, name: 'Ava', ...(profile.gender ? { gender: profile.gender } : {}) };
      },
    },
  };
  const deps: LineHolderDeps = {
    binding, store, companions, log, rooms, voice,
    secrets: { get: async (_binding: string, name: SecretName) => secrets.get(name) },
    control: {
      callReadiness: async (token: string) => {
        readinessTokens.push(token);
        const next = readiness.shift() ?? 'waiting';
        if ((next as string) === 'refused') throw new ChertError('unauthorized', 401, 'unauthorized');
        return next;
      },
    },
    config: { relayOrigin: relay.origin },
    nomiFor: async () => ({ ...link, client: { chat: (id, text) => link.client.chat(id, text), getNomi: id => link.client.getNomi(id) } }),
    options: {
      readinessPollMs: 20, readinessWaitMs: 2000, unsignalledGreetingDelayMs: 20, profileTtlMs: 60_000,
      relay: { welcomeTimeoutMs: 500, freshnessMs: 5000, backoffMs: () => 20 },
    },
  };
  const holder = new LineHolder(deps);
  holder.on('attention', reason => attention.push(reason));
  return { holder, store, binding, rooms, voice, companions, readiness, readinessTokens, secrets, chats, nomi, profile, attention, log, deps };
}
