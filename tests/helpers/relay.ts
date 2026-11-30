import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Logger } from '../../src/log.js';
import type { Incoming, Lifecycle, Cancel, RelayScope, Receipt } from '../../src/chert/protocol.js';

/** Credentials shaped like the real ones, so a test can prove none of them reaches a log line. */
export const CONNECTION_CREDENTIAL = `ftc_${'C'.repeat(43)}`;
export const OWNER_PHONE = '+15550001111';
export const STRANGER_PHONE = '+15550002222';
export const SENSITIVE = /ftc_|ftu_|ftk_|eyJ|sk-|5550001111|5550002222/;

export function testScope(generation = 3): RelayScope {
  return {
    project_id: '11111111-1111-4111-8111-111111111111', line_id: '22222222-2222-4222-8222-222222222222',
    binding_id: '33333333-3333-4333-8333-333333333333', binding_epoch: 1, instance_id: '44444444-4444-4444-8444-444444444444',
    connection_generation: generation, session_mode: 'byor',
  };
}

export function offer(scope: RelayScope, overrides: Partial<Incoming> = {}): Incoming {
  const now = Date.now();
  return {
    ...scope, call_id: randomUUID(), request_id: randomUUID(), v: 1, message_id: randomUUID(), type: 'call.incoming',
    integration_revision_id: randomUUID(), from: { type: 'phone_number', value: OWNER_PHONE },
    created_at: now, sent_at: now, deadline_at: now + 5000, prepare_deadline_at: now + 4000, remaining_ms: 5000,
    resource_expires_at: now + 600_000, media: { audio: true, video: false }, ...overrides,
  };
}

export function lifecycle(of: Incoming, scope: RelayScope, transition: Lifecycle['transition'], cursor = 1): Lifecycle {
  return {
    ...scope, call_id: of.call_id, request_id: of.request_id, v: 1, message_id: randomUUID(), type: 'call.lifecycle',
    event_id: randomUUID(), cursor, call_version: cursor, transition,
  };
}

export function cancel(of: Incoming, scope: RelayScope, terminal = true): Cancel {
  return {
    ...scope, call_id: of.call_id, request_id: of.request_id, v: 1, message_id: randomUUID(), type: 'call.cancel',
    call_version: 1, terminal, reason: 'caller_cancelled',
  };
}

export function receipt(of: Incoming, scope: RelayScope, action: Receipt['action']): Receipt {
  return {
    ...scope, call_id: of.call_id, request_id: of.request_id, v: 1, message_id: randomUUID(), type: 'decision.committed',
    action, call_version: 1, resource_expires_at: of.resource_expires_at,
  };
}

interface Connection {
  socket: WebSocket;
  authorization: string | undefined;
  frames: Record<string, unknown>[];
  closed: Promise<{ code: number; reason: string }>;
}

/** A relay on 127.0.0.1 that a test drives frame by frame. */
export class FakeRelay {
  readonly connections: Connection[] = [];
  private waiters: Array<() => void> = [];
  refuseWith: number | undefined;

  private constructor(private readonly server: WebSocketServer) {
    server.on('connection', (socket, request) => {
      let close!: (value: { code: number; reason: string }) => void;
      const connection: Connection = {
        socket, authorization: request.headers.authorization, frames: [],
        closed: new Promise(resolve => { close = resolve; }),
      };
      socket.on('message', data => { connection.frames.push(JSON.parse(data.toString()) as Record<string, unknown>); this.notify(); });
      socket.on('close', (code, reason) => { close({ code, reason: reason.toString() }); this.notify(); });
      this.connections.push(connection);
      this.notify();
    });
  }

  static async start(): Promise<FakeRelay> {
    let relay: FakeRelay | undefined;
    const server = new WebSocketServer({
      host: '127.0.0.1', port: 0, path: '/connect',
      verifyClient: (_info, done) => (relay?.refuseWith ? done(false, relay.refuseWith) : done(true)),
    });
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    relay = new FakeRelay(server);
    return relay;
  }

  get origin(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  latest(): Connection {
    const connection = this.connections.at(-1);
    if (!connection) throw new Error('no connection');
    return connection;
  }

  welcome(connection: Connection, scope: RelayScope, role: 'active' | 'standby' | 'draining' = 'active'): void {
    connection.socket.send(JSON.stringify({ ...scope, v: 1, message_id: randomUUID(), type: 'connection.welcome', role }));
  }

  send(connection: Connection, frame: unknown): void {
    connection.socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  /** Waits until the predicate holds, re-checking on every relay event and every 10 ms. */
  async until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > end) throw new Error('timed out waiting for the relay');
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 10);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async connection(index: number): Promise<Connection> {
    await this.until(() => this.connections.length > index);
    return this.connections[index]!;
  }

  async frame(connection: Connection, match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    await this.until(() => connection.frames.some(match));
    return connection.frames.find(match)!;
  }

  async close(): Promise<void> {
    for (const connection of this.connections) connection.socket.terminate();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }
}

/** A logger that keeps every line exactly as given, without the production redaction, so tests see what code passed. */
export function captureLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const keep = (level: string) => (event: string, fields: Record<string, unknown> = {}) => {
    lines.push(JSON.stringify({ level, event, ...fields }));
  };
  return { lines, info: keep('info'), warn: keep('warn'), error: keep('error') };
}

export async function eventually(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
