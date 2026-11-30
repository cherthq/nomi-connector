import { EventEmitter } from 'node:events';
import { WebSocket, type RawData } from 'ws';
import type { Logger } from '../log.js';
import {
  FRESHNESS_PING, Fault, MAX_FRAME_BYTES, ackSchema, cancelAck, declineFor, decisionSchema, lifecycleAck, parseFrame, sameScope,
  scopeOf, type Ack, type Cancel, type Code, type Decision, type InboundFrame, type Incoming, type Lifecycle, type Receipt,
  type RelayScope, type Welcome,
} from './protocol.js';

/**
 * One holder's connection to Chert's connector relay. It connects with the binding's connection credential, requires a
 * fresh welcome, keeps the connection only while the relay proves it is still polling Chert for us, hands each frame to
 * the handler, sends the answers, and reconnects with backoff until stopped.
 *
 * It stops for good, and says so with `line_taken`, when the relay refuses the credential or welcomes this binding as
 * anything but the active holder: another holder has the line, and connecting again would not change that.
 */

export type RelayState = 'connecting' | 'active' | 'standby' | 'draining' | 'stopped';
export type LineTakenCause = 'standby' | 'draining' | 'credential_refused';

export interface RelayHandler {
  /** An offer for this connection. Resolve with the decision for exactly this frame's owner fields. */
  incoming(frame: Incoming): Promise<Decision>;
  committed(frame: Receipt): void;
  /** The relay acknowledges every lifecycle event after this returns, also for calls the handler does not know. */
  lifecycle(frame: Lifecycle): void;
  cancel(frame: Cancel): void;
}

export interface RelayOptions {
  /** The relay's origin, `https://HOST`. Plain `http` is accepted only for a loopback host (tests). */
  origin: string;
  /** The `ftc_` connection credential. Sent only in the upgrade request's authorization header. */
  credential: string;
  /** The binding's scope from enrollment. Every welcome must match it and carry a newer connection generation. */
  scope: RelayScope;
  handler: RelayHandler;
  log: Logger;
  bindingId?: string;
  /** From the start of the upgrade to the welcome. */
  welcomeTimeoutMs?: number;
  /** Longest gap between two freshness pings before the connection is dropped. */
  freshnessMs?: number;
  /** Wait before the next attempt after `failures` failures in a row. */
  backoffMs?: (failures: number) => number;
  /** A connection that held this long ends a run of failures. */
  stableMs?: number;
}

interface RelayEvents {
  state: [RelayState];
  line_taken: [LineTakenCause];
}

export function defaultBackoff(failures: number): number {
  return Math.min(5000, 500 * 2 ** Math.min(failures, 4)) + Math.floor(Math.random() * 250);
}

/** `wss://HOST/connect` for the relay origin. The credential never travels over plain WebSocket to a remote host. */
export function relayUrl(origin: string): URL {
  const url = new URL(origin);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:' && loopback) url.protocol = 'ws:';
  else throw new Error('relay origin must be https');
  url.pathname = '/connect';
  url.search = '';
  url.hash = '';
  return url;
}

export class RelayConnection extends EventEmitter<RelayEvents> {
  private socket: WebSocket | undefined;
  private current: RelayScope;
  private status: RelayState = 'stopped';
  private running = false;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly url: URL;

  constructor(private readonly options: RelayOptions) {
    super();
    this.url = relayUrl(options.origin);
    this.current = scopeOf(options.scope);
  }

  get state(): RelayState {
    return this.status;
  }

  /** The scope of the newest welcome, or the enrolled scope before any welcome. */
  get scope(): RelayScope {
    return this.current;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  /** Closes the socket at once and stops reconnecting. */
  stop(): void {
    this.running = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
    this.setState('stopped');
  }

  private setState(next: RelayState): void {
    if (this.status === next) return;
    this.status = next;
    this.emit('state', next);
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.options.log.info(event, { binding_id: this.options.bindingId, ...fields });
  }

  private connect(): void {
    if (!this.running) return;
    this.setState('connecting');
    const socket = new WebSocket(this.url, {
      headers: { authorization: `Bearer ${this.options.credential}` },
      handshakeTimeout: this.options.welcomeTimeoutMs ?? 2000,
      maxPayload: MAX_FRAME_BYTES,
      followRedirects: false,
      perMessageDeflate: false,
    });
    this.socket = socket;
    const session = new SocketSession(this, socket, this.options);
    session.begin();
  }

  /** Called by the socket's session once it has closed. Decides whether, and when, to connect again. */
  closed(socket: WebSocket, outcome: SocketOutcome): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.log('relay_closed', { reason: outcome.reason, ...(outcome.status ? { status: outcome.status } : {}) });
    if (!this.running) return this.setState('stopped');
    if (outcome.status === 401 || outcome.status === 403) {
      this.running = false;
      this.setState('stopped');
      this.emit('line_taken', 'credential_refused');
      return;
    }
    if (outcome.role && outcome.role !== 'active') {
      this.running = false;
      this.setState(outcome.role);
      this.emit('line_taken', outcome.role);
      return;
    }
    if (outcome.heldMs >= (this.options.stableMs ?? 10_000)) this.failures = 0;
    const wait = (this.options.backoffMs ?? defaultBackoff)(this.failures);
    this.failures += 1;
    this.setState('connecting');
    this.retry = setTimeout(() => { this.retry = undefined; this.connect(); }, wait);
  }

  /** Called by the socket's session for a welcome. Returns the fault that refuses it, if any. */
  welcomed(socket: WebSocket, frame: Welcome): Code | undefined {
    if (this.socket !== socket) return 'stale_generation';
    if (!sameScope(frame, this.current, false)) return 'forbidden';
    if (frame.connection_generation <= this.current.connection_generation) return 'stale_generation';
    this.current = scopeOf(frame);
    if (frame.role === 'active') {
      this.setState('active');
      this.log('relay_active', { connection_generation: frame.connection_generation });
    }
    return undefined;
  }

  isCurrent(socket: WebSocket): boolean {
    return this.socket === socket;
  }
}

interface SocketOutcome {
  reason: string;
  status?: number;
  role?: Welcome['role'];
  heldMs: number;
}

/** The life of one socket: upgrade, welcome, freshness and frames. Ends by reporting one outcome to the connection. */
class SocketSession {
  private welcomedAt: number | undefined;
  private role: Welcome['role'] | undefined;
  private status: number | undefined;
  private reason = 'closed_by_relay';
  private welcomeTimer: ReturnType<typeof setTimeout> | undefined;
  private freshness: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly owner: RelayConnection, private readonly socket: WebSocket, private readonly options: RelayOptions) {}

  begin(): void {
    const { socket } = this;
    this.welcomeTimer = setTimeout(() => this.drop('welcome_timeout'), this.options.welcomeTimeoutMs ?? 2000);
    socket.on('unexpected-response', (_request, response) => {
      this.status = response.statusCode;
      this.reason = 'upgrade_refused';
      response.resume();
      socket.terminate();
    });
    // Only the relay's authority ping proves that it still polls Chert for this connection. Other pings, TCP liveness
    // and call frames do not.
    socket.on('ping', data => {
      if (this.welcomedAt !== undefined && this.owner.isCurrent(socket) && data.toString() === FRESHNESS_PING) this.renew();
    });
    socket.on('message', (data, binary) => void this.onMessage(data, binary));
    socket.on('error', () => { if (this.reason === 'closed_by_relay') this.reason = 'transport_failure'; });
    socket.on('close', () => {
      clearTimeout(this.welcomeTimer);
      clearTimeout(this.freshness);
      const heldMs = this.welcomedAt === undefined ? 0 : performance.now() - this.welcomedAt;
      this.owner.closed(socket, {
        reason: this.reason, heldMs, ...(this.status ? { status: this.status } : {}), ...(this.role ? { role: this.role } : {}),
      });
    });
  }

  private renew(): void {
    clearTimeout(this.freshness);
    this.freshness = setTimeout(() => this.drop('relay_stale'), this.options.freshnessMs ?? 5000);
  }

  private drop(reason: string): void {
    this.reason = reason;
    this.socket.terminate();
  }

  private refuse(code: Code): void {
    this.reason = code;
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1008, code);
    else this.socket.terminate();
  }

  private async onMessage(data: RawData, binary: boolean): Promise<void> {
    if (!this.owner.isCurrent(this.socket)) return;
    let frame: InboundFrame;
    try {
      if (binary) throw new Fault('invalid_frame');
      frame = parseFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    } catch (error) {
      return this.refuse(error instanceof Fault ? error.code : 'invalid_frame');
    }
    if (frame.type === 'connection.welcome') return this.onWelcome(frame);
    if (this.welcomedAt === undefined) return this.refuse('forbidden');
    const scope = this.owner.scope;
    if (!sameScope(frame, scope, false)) return this.refuse('forbidden');
    switch (frame.type) {
      case 'call.incoming':
        // An offer is answered only on the connection it came on.
        if (frame.connection_generation !== scope.connection_generation) return this.refuse('stale_generation');
        return this.answer(frame);
      case 'decision.committed':
        return this.guard(() => this.options.handler.committed(frame));
      case 'call.lifecycle':
        this.guard(() => this.options.handler.lifecycle(frame));
        return this.send(lifecycleAck(frame));
      case 'call.cancel':
        this.guard(() => this.options.handler.cancel(frame));
        return this.send(cancelAck(frame));
    }
  }

  private onWelcome(frame: Welcome): void {
    if (this.welcomedAt !== undefined) return this.refuse('stale_generation');
    const fault = this.owner.welcomed(this.socket, frame);
    if (fault) return this.refuse(fault);
    clearTimeout(this.welcomeTimer);
    this.welcomedAt = performance.now();
    this.renew();
    if (frame.role !== 'active') {
      this.role = frame.role;
      this.reason = `role_${frame.role}`;
      this.socket.close(1000, 'not_active');
    }
  }

  private async answer(frame: Incoming): Promise<void> {
    let decision: Decision;
    try {
      decision = await this.options.handler.incoming(frame);
    } catch {
      decision = declineFor(frame, 'preparation_failed');
    }
    // A decision made while the connection changed is not sent on the new one: the relay offers again there.
    if (!this.owner.isCurrent(this.socket) || decision.connection_generation !== this.owner.scope.connection_generation) return;
    this.send(decision);
  }

  private send(frame: Decision | Ack): void {
    const valid = frame.type === 'call.decision' ? decisionSchema.safeParse(frame).success : ackSchema.safeParse(frame).success;
    const text = JSON.stringify(frame);
    if (!valid || Buffer.byteLength(text) > MAX_FRAME_BYTES) {
      this.options.log.error('relay_frame_invalid', { binding_id: this.options.bindingId, call_id: frame.call_id, kind: frame.type });
      return;
    }
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(text);
  }

  /** A handler failure is logged and does not cost the connection: the relay still gets its acknowledgment. */
  private guard(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.options.log.error('relay_handler_failed', { binding_id: this.options.bindingId, error: error instanceof Error ? error.name : 'unknown' });
    }
  }
}
