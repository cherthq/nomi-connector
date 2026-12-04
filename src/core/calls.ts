import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChertError, normalizePhone, type ChertControl } from '../chert/control.js';
import {
  Budget, Fault, acceptFor, declineFor, rebaseDecision, relayScopeSchema, systemClock,
  type Cancel, type Clock, type Code, type Decision, type Incoming, type Lifecycle, type Receipt,
} from '../chert/protocol.js';
import { RelayConnection, type LineTakenCause, type RelayOptions, type RelayState } from '../chert/relay.js';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { NomiError, type NomiClient } from '../nomi/client.js';
import type { AttentionReason, Binding, CallRecord, CallState, Store } from '../store/types.js';
import type { CallRooms } from '../voice/room.js';
import type { VoiceCall, VoiceRunner } from '../voice/session.js';
import { ENDING_SOON, greetingFor } from '../voice/speech.js';
import type { Companions } from './companion.js';
import type { Secrets } from './secrets.js';

/**
 * Holds one ready binding's line for FaceTime Audio calls. It keeps the binding's relay connection, decides each offer
 * (only the paired owner, one call at a time), prepares the call's room with the connector's agent inside before it
 * accepts, greets once Chert reports `bridge_ready`, and ends everything the call started when the call ends.
 *
 * Every call is keyed by its call id and request id. A frame for a call that has ended, or for another request, never
 * touches the current call.
 */

/** The binding's Nomi, opened with the person's key. */
export interface NomiLink {
  client: Pick<NomiClient, 'chat' | 'getNomi'>;
  nomiId: string;
  nomiName: string | null;
}

export interface LineHolderOptions {
  clock?: Clock;
  /** How often Chert is asked whether the call reached `bridge_ready`, and for how long at most. */
  readinessPollMs?: number;
  readinessWaitMs?: number;
  /** Video calls are declined unless set: the connector has no picture to send. */
  acceptVideo?: boolean;
  /** Kept after the call's resource expiry before the call is ended from this side. */
  expiryGraceMs?: number;
  /** How long before the call's time runs out the caller is told so, once. */
  expiryWarningMs?: number;
  /** When Chert's call state cannot be read: how long after the bridge joins the greeting is said anyway. */
  unsignalledGreetingDelayMs?: number;
  /** How long the Nomi's profile (its gender, for the call voice) is used before it is read again. */
  profileTtlMs?: number;
  relay?: Pick<RelayOptions, 'welcomeTimeoutMs' | 'freshnessMs' | 'backoffMs' | 'stableMs'>;
}

export interface LineHolderDeps {
  binding: Binding;
  store: Store;
  secrets: Pick<Secrets, 'get'>;
  control: Pick<ChertControl, 'callReadiness'>;
  companions: Companions;
  config: Pick<Config, 'relayOrigin'>;
  log: Logger;
  rooms: CallRooms;
  voice: VoiceRunner;
  /** The binding's Nomi, or undefined when its key or its Nomi is missing. */
  nomiFor(bindingId: string): Promise<NomiLink | undefined>;
  options?: LineHolderOptions;
}

export interface LineHolderStatus {
  relay: RelayState;
  call: { callId: string; phase: CallPhase } | null;
}

type CallPhase = 'preparing' | 'accepted' | 'active' | 'ended';

interface LiveCall {
  key: string;
  callId: string;
  frame: Incoming;
  phase: CallPhase;
  serverNow: () => number;
  decision: Promise<Decision>;
  /** Aborted when the call ends; stops its preparation and its readiness reads. */
  stop: AbortController;
  room?: string;
  roomCreate?: Promise<string>;
  voice?: VoiceCall;
  usesCompanion: boolean;
  expiry?: ReturnType<typeof setTimeout>;
  warning?: ReturnType<typeof setTimeout>;
  /** When the call's time runs out: its resources, or the bridge's token if that ends first. */
  endsAt?: number;
  readyAt?: number;
  finishing?: Promise<void>;
}

interface Settled { digest: string; decision: Decision; ended: boolean }

/** What the call voice needs from the Nomi's profile, and when it was read. */
interface Profile { nomiId: string; gender: string | null; readAt: number }

interface LineHolderEvents {
  /** The binding needs the person: its line was taken, or a credential stopped working. */
  attention: [AttentionReason];
}

const PREPARE_MARGIN_MS = 250;
const SETTLED_LIMIT = 64;
const PROFILE_TTL_MS = 10 * 60_000;
const EXPIRY_WARNING_MS = 20_000;

export class LineHolder extends EventEmitter<LineHolderEvents> {
  private relay: RelayConnection | undefined;
  private running = false;
  private call: LiveCall | undefined;
  private readonly settled = new Map<string, Settled>();
  /** Offers being decided, so an offer the relay delivers again meanwhile gets the same answer. */
  private readonly deciding = new Map<string, { digest: string; decision: Promise<Decision> }>();
  private readonly endings = new Set<Promise<void>>();
  /** Call record writes, in order: a late write never lands after a newer one. */
  private records: Promise<void> = Promise.resolve();
  private readonly told = new Set<AttentionReason>();
  private profile: Profile | undefined;
  private profileRead: Promise<void> | undefined;
  private readonly clock: Clock;
  private readonly bindingId: string;

  constructor(private readonly deps: LineHolderDeps) {
    super();
    this.clock = deps.options?.clock ?? systemClock;
    this.bindingId = deps.binding.id;
  }

  /** Connects to the relay and starts answering. Resolves once started; the connection itself retries in the background. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const scope = relayScopeSchema.safeParse(this.deps.binding.connectorScope);
    const credential = await this.deps.secrets.get(this.bindingId, 'connector_connection').catch(() => undefined);
    if (!scope.success || !credential) {
      this.running = false;
      this.log('warn', 'line_holder_unconfigured');
      this.attention('line_unavailable');
      return;
    }
    await this.closeLeftoverCalls();
    void this.deps.voice.prewarm().catch(() => this.log('warn', 'voice_prewarm_failed'));
    // Read ahead, so the first call already speaks in the companion's voice.
    void this.deps.nomiFor(this.bindingId).then(link => { if (link) this.companionGender(link); }, () => undefined);
    if (!this.running) return;
    const relay = new RelayConnection({
      origin: this.deps.config.relayOrigin, credential, scope: scope.data, log: this.deps.log, bindingId: this.bindingId,
      ...this.deps.options?.relay,
      handler: {
        incoming: frame => this.incoming(frame),
        committed: frame => this.committed(frame),
        lifecycle: frame => this.lifecycle(frame),
        cancel: frame => this.cancel(frame),
      },
    });
    relay.on('line_taken', cause => void this.lineTaken(cause));
    this.relay = relay;
    relay.start();
  }

  /** Closes the relay socket at once, then ends the call in progress and everything it started. */
  async stop(): Promise<void> {
    this.running = false;
    this.relay?.stop();
    const call = this.call;
    if (call?.phase === 'preparing') {
      call.stop.abort();
      await call.decision;
    } else if (call) void this.finish(call, 'ended', 'connector_stopped');
    await Promise.all([...this.endings]);
    await this.records;
  }

  status(): LineHolderStatus {
    const call = this.call;
    return { relay: this.relay?.state ?? 'stopped', call: call ? { callId: call.callId, phase: call.phase } : null };
  }

  // Offers.

  private async incoming(frame: Incoming): Promise<Decision> {
    const key = keyOf(frame);
    const digest = digestOf(frame);
    const current = this.call;
    if (current?.key === key) {
      if (digestOf(current.frame) !== digest) return declineFor(frame, 'request_conflict');
      if (current.phase === 'ended') return declineFor(frame, 'terminal');
      return rebaseDecision(await current.decision, frame);
    }
    const earlier = this.settled.get(key);
    if (earlier) {
      if (earlier.digest !== digest) return declineFor(frame, 'request_conflict');
      return earlier.ended ? declineFor(frame, 'terminal') : rebaseDecision(earlier.decision, frame);
    }
    const underway = this.deciding.get(key);
    if (underway) return underway.digest === digest ? rebaseDecision(await underway.decision, frame) : declineFor(frame, 'request_conflict');
    const decision = this.decide(frame);
    this.deciding.set(key, { digest, decision });
    try {
      return await decision;
    } finally {
      this.deciding.delete(key);
    }
  }

  private async decide(frame: Incoming): Promise<Decision> {
    const offeredAt = new Date(this.clock.wall());
    let budget: Budget;
    try {
      budget = new Budget(this.clock, frame);
    } catch {
      return this.refuse(frame, 'invalid_deadline', offeredAt);
    }
    if (frame.media.video && !this.deps.options?.acceptVideo) return this.refuse(frame, 'readiness_invalid', offeredAt);
    if (!(await this.fromOwner(frame))) return this.refuse(frame, 'forbidden', offeredAt);
    const companion = this.deps.companions.get(this.bindingId);
    // Checked and claimed with no wait in between, so two offers at once cannot both pass.
    if (this.call || companion.activeCall) return this.refuse(frame, 'agent_capacity_exhausted', offeredAt);
    const call: LiveCall = {
      key: keyOf(frame), callId: frame.call_id, frame, phase: 'preparing', decision: Promise.resolve(declineFor(frame, 'preparation_failed')),
      stop: new AbortController(), usesCompanion: false, serverNow: () => budget.serverNow(),
    };
    this.call = call;
    call.decision = this.prepare(call, budget, offeredAt);
    return call.decision;
  }

  private async fromOwner(frame: Incoming): Promise<boolean> {
    if (frame.from?.type !== 'phone_number') return false;
    const stored = await this.deps.secrets.get(this.bindingId, 'owner_phone').catch(() => undefined);
    const owner = stored ? normalizePhone(stored) : null;
    return owner !== null && owner === frame.from.value;
  }

  private refuse(frame: Incoming, reason: Code, offeredAt: Date): Decision {
    const decision = declineFor(frame, reason);
    this.remember(frame, decision, false);
    this.log('info', 'call_declined', { call_id: frame.call_id, request_id: frame.request_id, reason });
    // A refused second offer for the call in progress must not overwrite that call's record.
    if (this.call?.callId !== frame.call_id) {
      this.write(() => this.deps.store.upsertCall(record(this.bindingId, frame.call_id, offeredAt, { state: 'declined', reason, decidedAt: new Date(this.clock.wall()) })));
    }
    return decision;
  }

  /** Creates the room, gets the agent into it, and only then accepts. Anything that misses the deadline declines. */
  private async prepare(call: LiveCall, budget: Budget, offeredAt: Date): Promise<Decision> {
    const { frame } = call;
    const started = this.clock.mono();
    const within = <T>(work: Promise<T>) => bounded(work, budget.remaining(true) - PREPARE_MARGIN_MS, call.stop.signal);
    try {
      const link = await within(this.deps.nomiFor(this.bindingId));
      if (!link) throw new Fault('agent_unavailable');
      await within(this.deps.store.upsertCall(record(this.bindingId, call.callId, offeredAt, { state: 'offered' })))
        .catch(error => { throw error instanceof Fault ? error : new Fault('journal_unavailable'); });
      call.roomCreate = this.deps.rooms.createRoom(call.callId, frame.resource_expires_at, call.serverNow).then(name => (call.room = name));
      const room = await within(call.roomCreate);
      const [agent, bridge] = await Promise.all([
        this.deps.rooms.agentGrant(room, frame.resource_expires_at),
        this.deps.rooms.bridgeGrant(room, call.callId, frame.resource_expires_at),
      ]);
      const currentBinding = await within(this.deps.store.getBinding(this.bindingId));
      call.voice = this.deps.voice.start({
        voiceChoice: currentBinding?.voiceChoice,
        callId: call.callId, livekitUrl: this.deps.rooms.livekitUrl, agentToken: agent.token, bridgeIdentity: bridge.identity,
        greeting: greetingFor(link.nomiName ?? this.deps.binding.nomiName), reply: this.replyFor(call, link),
        companionGender: this.companionGender(link),
      });
      await within(call.voice.joined);
      budget.assert(true);
      call.endsAt = Math.min(frame.resource_expires_at, bridge.expiresAt);
      const decision = acceptFor(frame, {
        livekitUrl: this.deps.rooms.livekitUrl, participantToken: bridge.token, remoteParticipantIdentity: agent.identity,
        sessionExpiresAt: call.endsAt,
      });
      if (call.stop.signal.aborted) throw new Fault('terminal');
      if (!this.deps.companions.get(this.bindingId).beginCall(call.callId)) throw new Fault('agent_capacity_exhausted');
      call.usesCompanion = true;
      call.phase = 'accepted';
      this.log('info', 'call_accepted', { call_id: call.callId, request_id: frame.request_id, ms: Math.round(this.clock.mono() - started) });
      this.write(() => this.deps.store.updateCall(this.bindingId, call.callId, { state: 'accepted', room, decidedAt: new Date(this.clock.wall()) }));
      this.follow(call);
      return decision;
    } catch (error) {
      const reason: Code = error instanceof Fault ? (error.code === 'deadline_exceeded' ? 'preparation_failed' : error.code) : 'preparation_failed';
      const decision = declineFor(frame, reason);
      this.log('info', 'call_declined', { call_id: call.callId, request_id: frame.request_id, reason, ms: Math.round(this.clock.mono() - started) });
      call.phase = 'ended';
      call.stop.abort();
      if (this.call === call) this.call = undefined;
      this.remember(frame, decision, false);
      this.write(() => this.deps.store.updateCall(this.bindingId, call.callId, { state: 'declined', reason, decidedAt: new Date(this.clock.wall()) }));
      this.track(this.cleanUp(call, reason));
      return decision;
    }
  }

  /** Each caller turn waits for the companion like any text, then goes to Nomi once. */
  private replyFor(call: LiveCall, link: NomiLink): (text: string) => Promise<string> {
    const companion = this.deps.companions.get(this.bindingId);
    return text => companion.run(async () => {
      // A turn still queued when its call ended is not sent: nobody would hear the answer.
      if (call.phase === 'ended') throw new Error('call ended');
      try {
        return (await link.client.chat(link.nomiId, text)).replyMessage.text;
      } catch (error) {
        if (error instanceof NomiError && error.kind === 'unauthorized') this.attention('nomi_key_invalid');
        if (error instanceof NomiError && error.kind === 'not_found') this.attention('nomi_missing');
        throw error;
      }
    });
  }

  /**
   * The Nomi's gender for the call voice, from memory. The profile is read once per binding and again after a while; a
   * call never waits for it and speaks in the default voice until it is known. A failed read changes nothing else: the
   * voice is not a reason to bother the person. The read is not a message, so it does not queue behind the companion's
   * messages: Nomi refuses only a second message while it is answering one.
   */
  private companionGender(link: NomiLink): string | null | undefined {
    const known = this.profile?.nomiId === link.nomiId ? this.profile : undefined;
    const ttl = this.deps.options?.profileTtlMs ?? PROFILE_TTL_MS;
    if ((!known || this.clock.mono() - known.readAt >= ttl) && !this.profileRead) {
      this.profileRead = link.client.getNomi(link.nomiId).then(
        nomi => { this.profile = { nomiId: link.nomiId, gender: nomi.gender ?? null, readAt: this.clock.mono() }; },
        (error: unknown) => this.log('warn', 'nomi_profile_unavailable', { kind: error instanceof NomiError ? error.kind : 'unknown' }),
      ).finally(() => { this.profileRead = undefined; });
    }
    return known?.gender;
  }

  // After the accept.

  private follow(call: LiveCall): void {
    const voice = call.voice!;
    void voice.ended.then(reason => this.finish(call, reason === 'voice_failed' || reason === 'voice_error' || reason === 'join_failed' ? 'failed' : 'ended', reason));
    const graceMs = this.deps.options?.expiryGraceMs ?? 5000;
    call.expiry = setTimeout(() => void this.finish(call, 'ended', 'resource_expired'),
      Math.max(0, call.frame.resource_expires_at + graceMs - call.serverNow()));
    call.expiry.unref?.();
    const warnAt = (call.endsAt ?? call.frame.resource_expires_at) - (this.deps.options?.expiryWarningMs ?? EXPIRY_WARNING_MS);
    const warnIn = warnAt - call.serverNow();
    if (warnIn > 0) {
      call.warning = setTimeout(() => {
        // Only a call that is under way is warned: one never greeted has nobody to tell.
        if (!isOver(call) && call.readyAt !== undefined) call.voice?.notice(ENDING_SOON);
      }, warnIn);
      call.warning.unref?.();
    }
    void this.awaitBridgeReady(call);
  }

  /**
   * Reads the call from Chert until the line reports `bridge_ready`, then greets. The line ends a call that hears nothing
   * within 10 seconds of it, and a greeting before it may be lost while FaceTime connects.
   */
  private async awaitBridgeReady(call: LiveCall): Promise<void> {
    const every = this.deps.options?.readinessPollMs ?? 400;
    const until = this.clock.mono() + (this.deps.options?.readinessWaitMs ?? 30_000);
    // The project API key does not run out; the 30-day sign-in credential is the fallback. Without either, the call
    // would never be greeted and the line would end it, so the greeting falls back to the bridge joining.
    const apiKey = await this.deps.secrets.get(this.bindingId, 'chert_api_key').catch(() => undefined);
    const login = apiKey ?? await this.deps.secrets.get(this.bindingId, 'chert_login').catch(() => undefined);
    if (!login) {
      this.log('warn', 'call_readiness_unavailable', { call_id: call.callId });
      return this.greetWithoutSignal(call);
    }
    const { project_id: project, line_id: line } = call.frame;
    while (!isOver(call) && this.clock.mono() < until) {
      const startedAt = this.clock.mono();
      const state = await this.deps.control.callReadiness(login, project, line, call.callId).catch((error: unknown) => {
        if (error instanceof ChertError && (error.kind === 'unauthorized' || error.kind === 'forbidden')) return 'refused' as const;
        return 'waiting' as const;
      });
      if (isOver(call)) return;
      if (state === 'refused') {
        this.attention(apiKey ? 'chert_key_invalid' : 'chert_login_expired');
        return this.greetWithoutSignal(call);
      }
      if (state === 'terminal') return void this.finish(call, 'ended', 'call_terminal');
      if (state === 'ready') return this.bridgeReady(call);
      const wait = Math.max(0, startedAt + every - this.clock.mono());
      await sleep(wait, undefined, { signal: call.stop.signal }).catch(() => undefined);
    }
    if (isOver(call)) return;
    // No bridge_ready in the whole window: if the bridge never even joined, nobody is on this call.
    if (!call.voice?.bridgeSeen()) return void this.finish(call, 'failed', 'bridge_absent');
    this.log('warn', 'call_bridge_ready_missing', { call_id: call.callId });
  }

  /**
   * Last resort when Chert's call state cannot be read: greet a moment after the line's bridge is in the room. The
   * greeting may be clipped while FaceTime connects, but silence would certainly end the call.
   */
  private async greetWithoutSignal(call: LiveCall): Promise<void> {
    const until = this.clock.mono() + (this.deps.options?.readinessWaitMs ?? 30_000);
    while (!isOver(call) && !call.voice?.bridgeSeen() && this.clock.mono() < until) {
      await sleep(250, undefined, { signal: call.stop.signal }).catch(() => undefined);
    }
    if (isOver(call) || !call.voice?.bridgeSeen()) return;
    await sleep(this.deps.options?.unsignalledGreetingDelayMs ?? 2000, undefined, { signal: call.stop.signal }).catch(() => undefined);
    if (isOver(call)) return;
    this.log('warn', 'call_greeted_without_bridge_ready', { call_id: call.callId });
    return this.bridgeReady(call);
  }

  private async bridgeReady(call: LiveCall): Promise<void> {
    call.readyAt = this.clock.wall();
    call.voice?.greet();
    if (call.phase === 'accepted') call.phase = 'active';
    this.log('info', 'call_bridge_ready', { call_id: call.callId });
    this.write(() => this.deps.store.updateCall(this.bindingId, call.callId, { state: 'active', bridgeReadyAt: new Date(call.readyAt!) }));
  }

  // Relay frames after the offer. Each one acts only on the call with the same call id and request id.

  private committed(frame: Receipt): void {
    const call = this.callFor(frame);
    if (call && frame.action === 'decline' && call.phase !== 'preparing') void this.finish(call, 'failed', 'declined_by_chert');
  }

  private lifecycle(frame: Lifecycle): void {
    const call = this.callFor(frame);
    if (!call) return;
    if (frame.transition === 'started') {
      if (call.phase === 'accepted') {
        call.phase = 'active';
        this.write(() => this.deps.store.updateCall(this.bindingId, call.callId, { state: 'active' }));
      }
      return;
    }
    if (call.phase === 'preparing') call.stop.abort();
    else void this.finish(call, frame.transition === 'failed' ? 'failed' : 'ended', `lifecycle_${frame.transition}`);
  }

  private cancel(frame: Cancel): void {
    const call = this.callFor(frame);
    if (!call) return;
    // Before the answer a cancel stops the preparation; after it, only a terminal cancel ends the call.
    if (call.phase === 'preparing') call.stop.abort();
    else if (frame.terminal) void this.finish(call, 'ended', `cancel_${frame.reason}`);
  }

  private callFor(owner: { call_id: string; request_id: string }): LiveCall | undefined {
    const call = this.call;
    return call && call.key === keyOf(owner) && call.phase !== 'ended' ? call : undefined;
  }

  // Ending.

  /** Ends a call once: frees the line and the companion at once, then removes the voice and the room. */
  private finish(call: LiveCall, state: Extract<CallState, 'ended' | 'failed'>, reason: string): Promise<void> {
    if (call.finishing) return call.finishing;
    // A call not yet answered is stopped through its preparation, which declines it and cleans up.
    if (call.phase === 'preparing') {
      call.stop.abort();
      return call.decision.then(() => undefined);
    }
    const metrics = call.voice?.metrics() ?? {};
    call.phase = 'ended';
    call.stop.abort();
    clearTimeout(call.expiry);
    clearTimeout(call.warning);
    if (this.call === call) this.call = undefined;
    if (call.usesCompanion) this.deps.companions.get(this.bindingId).endCall(call.callId);
    this.settled.set(call.key, { digest: digestOf(call.frame), decision: declineFor(call.frame, 'terminal'), ended: true });
    this.trim();
    this.log('info', 'call_ended', { call_id: call.callId, request_id: call.frame.request_id, state, reason, ...metrics });
    call.finishing = this.track((async () => {
      await this.cleanUp(call, reason);
      const final = { ...metrics, ...(call.voice?.metrics() ?? {}) };
      await this.write(() => this.deps.store.updateCall(this.bindingId, call.callId, { state, reason, endedAt: new Date(this.clock.wall()), metrics: final }));
    })());
    return call.finishing;
  }

  private async cleanUp(call: LiveCall, reason: string): Promise<void> {
    await call.voice?.end(reason).catch(() => undefined);
    // A room still being created when the preparation gave up is removed once it exists.
    await call.roomCreate?.catch(() => undefined);
    if (!call.room) return;
    await this.deps.rooms.deleteRoom(call.room).catch(() => this.log('warn', 'call_room_delete_failed', { call_id: call.callId }));
  }

  /** Calls an earlier process left open cannot be served any more: their rooms go, and their records say why. */
  private async closeLeftoverCalls(): Promise<void> {
    const open = await this.deps.store.listOpenCalls().catch(() => [] as CallRecord[]);
    for (const left of open.filter(c => c.bindingId === this.bindingId)) {
      if (left.room) await this.deps.rooms.deleteRoom(left.room).catch(() => this.log('warn', 'call_room_delete_failed', { call_id: left.callId }));
      await this.write(() => this.deps.store.updateCall(this.bindingId, left.callId, { state: 'failed', reason: 'connector_restarted', endedAt: new Date(this.clock.wall()) }));
    }
  }

  // Attention.

  private async lineTaken(cause: LineTakenCause): Promise<void> {
    if (!this.running) return;
    this.log('warn', 'line_taken', { cause });
    // Only calls are affected: texts go on, so the binding stays ready and only gains the reason. A binding that is not
    // ready (for example just disconnected) is left alone, so nobody sees a stale "line taken".
    const binding = await this.deps.store.getBinding(this.bindingId).catch(() => undefined);
    if (this.running && binding?.state === 'ready') {
      await this.deps.store.updateBinding(this.bindingId, { reason: 'line_taken' })
        .catch(() => this.log('error', 'binding_update_failed'));
    }
    this.attention('line_taken');
  }

  private attention(reason: AttentionReason): void {
    if (this.told.has(reason)) return;
    this.told.add(reason);
    this.emit('attention', reason);
  }

  // Small helpers.

  private remember(frame: Incoming, decision: Decision, ended: boolean): void {
    this.settled.set(keyOf(frame), { digest: digestOf(frame), decision, ended });
    this.trim();
  }

  private trim(): void {
    while (this.settled.size > SETTLED_LIMIT) this.settled.delete(this.settled.keys().next().value!);
  }

  private track(work: Promise<void>): Promise<void> {
    const task = work.catch(() => undefined).finally(() => this.endings.delete(task));
    this.endings.add(task);
    return task;
  }

  /** Queues a call record write. A failed write is logged and never changes what happens to the call. */
  private write(work: () => Promise<unknown>): Promise<void> {
    this.records = this.records.then(work).then(() => undefined, () => this.log('error', 'call_record_failed'));
    return this.records;
  }

  private log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log[level](event, { binding_id: this.bindingId, ...fields });
  }
}

/** A call's phase changes while its tasks wait, so it is read through a function, never narrowed once. */
const isOver = (call: LiveCall) => call.phase === 'ended';

const keyOf = (owner: { call_id: string; request_id: string }) => `${owner.call_id}:${owner.request_id}`;

/** What makes an offer the same offer when the relay delivers it again. */
function digestOf(frame: Incoming): string {
  return JSON.stringify([
    frame.integration_revision_id, frame.created_at, frame.deadline_at, frame.prepare_deadline_at, frame.resource_expires_at,
    frame.media.video, frame.from?.type ?? null, frame.from?.value ?? null,
  ]);
}

function record(bindingId: string, callId: string, offeredAt: Date, patch: Partial<CallRecord>): CallRecord {
  return {
    bindingId, callId, state: 'offered', reason: null, room: null, offeredAt, decidedAt: null, bridgeReadyAt: null, endedAt: null,
    metrics: {}, ...patch,
  };
}

/** The work, unless the time runs out first (`preparation_failed`) or the call is stopped (`terminal`). */
function bounded<T>(work: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new Fault('terminal'));
    if (ms <= 0) return reject(new Fault('preparation_failed'));
    const timer = setTimeout(() => reject(new Fault('preparation_failed')), ms);
    const onAbort = () => reject(new Fault('terminal'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    });
  });
}
