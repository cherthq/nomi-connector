import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RelayConnection, relayUrl, type LineTakenCause, type RelayHandler } from '../src/chert/relay.js';
import { declineFor, type Decision, type Incoming } from '../src/chert/protocol.js';
import { CONNECTION_CREDENTIAL, FakeRelay, SENSITIVE, cancel, captureLogger, eventually, lifecycle, offer, testScope } from './helpers/relay.js';

const fast = { welcomeTimeoutMs: 300, freshnessMs: 300, backoffMs: () => 20, stableMs: 10_000 };

function handler(overrides: Partial<RelayHandler> = {}): RelayHandler & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    incoming: async frame => { seen.push('incoming'); return declineFor(frame, 'agent_unavailable'); },
    committed: () => { seen.push('committed'); },
    lifecycle: () => { seen.push('lifecycle'); },
    cancel: () => { seen.push('cancel'); },
    ...overrides,
  };
}

describe('relay connection', () => {
  let relay: FakeRelay;
  let connection: RelayConnection | undefined;
  const log = captureLogger();

  beforeEach(async () => { relay = await FakeRelay.start(); log.lines.length = 0; });
  afterEach(async () => { connection?.stop(); connection = undefined; await relay.close(); });

  const open = (h: RelayHandler = handler(), scope = testScope(3)) => {
    connection = new RelayConnection({ origin: relay.origin, credential: CONNECTION_CREDENTIAL, scope, handler: h, log, ...fast });
    connection.start();
    return connection;
  };

  it('sends the credential as a bearer header and becomes active on a newer welcome', async () => {
    const holder = open();
    const first = await relay.connection(0);
    expect(first.authorization).toBe(`Bearer ${CONNECTION_CREDENTIAL}`);
    expect(holder.state).toBe('connecting');
    relay.welcome(first, testScope(4));
    await eventually(() => holder.state === 'active');
    expect(holder.scope.connection_generation).toBe(4);
  });

  it('drops a connection without a welcome in time and connects again', async () => {
    open();
    const first = await relay.connection(0);
    await first.closed;
    await relay.connection(1);
  });

  it('refuses a welcome that is not newer than the last generation seen', async () => {
    const holder = open();
    const first = await relay.connection(0);
    relay.welcome(first, testScope(3));
    expect((await first.closed).reason).toBe('stale_generation');
    expect(holder.state).not.toBe('active');
    const second = await relay.connection(1);
    relay.welcome(second, testScope(5));
    await eventually(() => holder.state === 'active');
  });

  it('refuses a welcome for another binding', async () => {
    open();
    const first = await relay.connection(0);
    relay.welcome(first, { ...testScope(4), binding_id: '55555555-5555-4555-8555-555555555555' });
    expect((await first.closed).reason).toBe('forbidden');
  });

  it('terminates a connection the relay stops proving fresh, and keeps one that it does', async () => {
    const holder = open();
    const first = await relay.connection(0);
    relay.welcome(first, testScope(4));
    await eventually(() => holder.state === 'active');
    // Pings with the authority payload keep it for well past the freshness window.
    const pinger = setInterval(() => first.socket.ping('chert-authority-v1'), 100);
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(relay.connections).toHaveLength(1);
    clearInterval(pinger);
    // Other pings do not count.
    const other = setInterval(() => first.socket.ping('something-else'), 100);
    await first.closed;
    clearInterval(other);
    const second = await relay.connection(1);
    relay.welcome(second, testScope(5));
    await eventually(() => holder.state === 'active');
  });

  it('reconnects after the relay closes the connection', async () => {
    const holder = open();
    const first = await relay.connection(0);
    relay.welcome(first, testScope(4));
    await eventually(() => holder.state === 'active');
    first.socket.close(1001, 'restart');
    const second = await relay.connection(1);
    relay.welcome(second, testScope(5));
    await eventually(() => holder.state === 'active' && holder.scope.connection_generation === 5);
  });

  it('stops and reports the line taken when welcomed as draining or standby', async () => {
    for (const role of ['draining', 'standby'] as const) {
      const taken: LineTakenCause[] = [];
      const holder = open();
      holder.on('line_taken', cause => taken.push(cause));
      const before = relay.connections.length;
      const socket = await relay.connection(before);
      relay.welcome(socket, testScope(4), role);
      await eventually(() => taken.length === 1);
      expect(taken).toEqual([role]);
      expect(holder.state).toBe(role);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(relay.connections).toHaveLength(before + 1);
      holder.stop();
    }
  });

  it('stops and reports the line taken when the relay refuses the credential', async () => {
    relay.refuseWith = 401;
    const taken: LineTakenCause[] = [];
    const holder = open();
    holder.on('line_taken', cause => taken.push(cause));
    await eventually(() => taken.length === 1);
    expect(taken).toEqual(['credential_refused']);
    expect(holder.state).toBe('stopped');
  });

  it('answers an offer with the handler decision before its deadline', async () => {
    const holder = open();
    const first = await relay.connection(0);
    const scope = testScope(4);
    relay.welcome(first, scope);
    await eventually(() => holder.state === 'active');
    const frame = offer(scope);
    relay.send(first, frame);
    const decision = await relay.frame(first, f => f.type === 'call.decision');
    expect(Date.now()).toBeLessThan(frame.prepare_deadline_at);
    expect(decision).toMatchObject({ call_id: frame.call_id, request_id: frame.request_id, connection_generation: 4, action: 'decline', reason: 'agent_unavailable' });
  });

  it('does not answer an offer of an older connection, and refuses it', async () => {
    const holder = open();
    const first = await relay.connection(0);
    relay.welcome(first, testScope(4));
    await eventually(() => holder.state === 'active');
    relay.send(first, offer(testScope(3)));
    expect((await first.closed).reason).toBe('stale_generation');
    expect(first.frames.filter(f => f.type === 'call.decision')).toHaveLength(0);
  });

  it('does not send a decision made while the connection changed', async () => {
    let release!: (decision: Decision) => void;
    let pendingFrame: Incoming | undefined;
    const holder = open(handler({ incoming: frame => { pendingFrame = frame; return new Promise(resolve => { release = resolve; }); } }));
    const first = await relay.connection(0);
    relay.welcome(first, testScope(4));
    await eventually(() => holder.state === 'active');
    relay.send(first, offer(testScope(4)));
    await eventually(() => pendingFrame !== undefined);
    first.socket.terminate();
    const second = await relay.connection(1);
    relay.welcome(second, testScope(5));
    await eventually(() => holder.state === 'active');
    release(declineFor(pendingFrame!, 'agent_unavailable'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(second.frames.filter(f => f.type === 'call.decision')).toHaveLength(0);
  });

  it('acknowledges lifecycle and cancel frames, also for unknown calls and when the handler fails', async () => {
    const holder = open(handler({ lifecycle: () => { throw new Error('boom'); } }));
    const first = await relay.connection(0);
    const scope = testScope(4);
    relay.welcome(first, scope);
    await eventually(() => holder.state === 'active');
    const unknown = offer(scope);
    const event = lifecycle(unknown, scope, 'ended', 7);
    relay.send(first, event);
    const ack = await relay.frame(first, f => f.type === 'lifecycle.ack');
    expect(ack).toMatchObject({ call_id: unknown.call_id, event_id: event.event_id, cursor: 7, v: 1 });
    const stop = cancel(unknown, scope);
    relay.send(first, stop);
    const cancelAck = await relay.frame(first, f => f.type === 'cancel.ack');
    expect(cancelAck).toMatchObject({ call_id: unknown.call_id, event_id: stop.message_id, cursor: 0 });
    expect(holder.state).toBe('active');
  });

  it('closes on a malformed frame and on a frame before the welcome', async () => {
    open();
    const first = await relay.connection(0);
    relay.send(first, '{"v":1,"type":"call.incoming"}');
    expect((await first.closed).reason).toBe('invalid_frame');
    const second = await relay.connection(1);
    relay.send(second, offer(testScope(4)));
    expect((await second.closed).reason).toBe('forbidden');
  });

  it('closes the socket at once on stop and does not reconnect', async () => {
    const holder = open();
    const first = await relay.connection(0);
    relay.welcome(first, testScope(4));
    await eventually(() => holder.state === 'active');
    holder.stop();
    await first.closed;
    expect(holder.state).toBe('stopped');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(relay.connections).toHaveLength(1);
  });

  it('never writes a credential to the log', async () => {
    relay.refuseWith = 403;
    const holder = open();
    await eventually(() => holder.state === 'stopped');
    expect(log.lines.length).toBeGreaterThan(0);
    for (const line of log.lines) expect(line).not.toMatch(SENSITIVE);
  });

  it('uses wss for the relay origin and refuses plain http to a remote host', () => {
    expect(relayUrl('https://relay.example.com/').href).toBe('wss://relay.example.com/connect');
    expect(relayUrl('http://127.0.0.1:9000').href).toBe('ws://127.0.0.1:9000/connect');
    expect(() => relayUrl('http://relay.example.com')).toThrow();
  });
});
