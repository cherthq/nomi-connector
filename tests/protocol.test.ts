import { describe, expect, it } from 'vitest';
import {
  Budget, Fault, MAX_FRAME_BYTES, acceptFor, declineFor, parseFrame, rebaseDecision, sameScope, type Clock, type Incoming,
} from '../src/chert/protocol.js';
import { cancel, lifecycle, offer, receipt, testScope } from './helpers/relay.js';

function fault(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof Fault ? error.code : 'other';
  }
}

describe('relay frames', () => {
  const scope = testScope(4);

  it('parses every frame the relay sends', () => {
    const call = offer(scope);
    expect(parseFrame(JSON.stringify(call)).type).toBe('call.incoming');
    expect(parseFrame(JSON.stringify(lifecycle(call, scope, 'started'))).type).toBe('call.lifecycle');
    expect(parseFrame(JSON.stringify(cancel(call, scope))).type).toBe('call.cancel');
    expect(parseFrame(JSON.stringify(receipt(call, scope, 'accept'))).type).toBe('decision.committed');
    expect(parseFrame(JSON.stringify({ ...scope, v: 1, message_id: 'm1', type: 'connection.welcome', role: 'active' })).type).toBe('connection.welcome');
  });

  it('accepts an offer without a caller, and with an email caller', () => {
    expect(parseFrame(JSON.stringify(offer(scope, { from: null }))).type).toBe('call.incoming');
    expect(parseFrame(JSON.stringify(offer(scope, { from: { type: 'email', value: 'someone@example.com' } }))).type).toBe('call.incoming');
  });

  it('refuses unknown fields, other versions, oversized frames, decisions and garbage', () => {
    expect(fault(() => parseFrame(JSON.stringify({ ...offer(scope), extra: 1 })))).toBe('invalid_frame');
    expect(fault(() => parseFrame(JSON.stringify({ ...offer(scope), v: 2 })))).toBe('unsupported_protocol');
    expect(fault(() => parseFrame('x'.repeat(MAX_FRAME_BYTES + 1)))).toBe('frame_too_large');
    expect(fault(() => parseFrame(JSON.stringify(declineFor(offer(scope), 'forbidden'))))).toBe('invalid_frame');
    expect(fault(() => parseFrame('{not json'))).toBe('invalid_frame');
    expect(fault(() => parseFrame(JSON.stringify(offer(scope, { from: { type: 'phone_number', value: '5551234' } }))))).toBe('invalid_frame');
  });

  it('builds decisions that carry the offer owner fields', () => {
    const call = offer(scope);
    const decline = declineFor(call, 'forbidden');
    expect(decline).toMatchObject({ call_id: call.call_id, request_id: call.request_id, connection_generation: 4, action: 'decline', reason: 'forbidden' });
    expect(decline).not.toHaveProperty('from');
    const accept = acceptFor(call, { livekitUrl: 'wss://lk.example.com', participantToken: 'a.b.c', remoteParticipantIdentity: 'nomi-agent-x', sessionExpiresAt: 1.5e12 + 0.7 });
    expect(accept).toMatchObject({ action: 'accept', session_expires_at: 1.5e12 });
    const again = rebaseDecision(accept, { ...call, connection_generation: 9 });
    expect(again).toMatchObject({ action: 'accept', connection_generation: 9, participant_token: 'a.b.c' });
    expect(again.message_id).not.toBe(accept.message_id);
  });

  it('refuses an accept that the control plane would refuse', () => {
    const call = offer(scope);
    expect(() => acceptFor(call, { livekitUrl: 'ws://lk.example.com', participantToken: 'a.b.c', remoteParticipantIdentity: 'x', sessionExpiresAt: 1 })).toThrow();
    expect(() => acceptFor(call, { livekitUrl: 'wss://lk.example.com', participantToken: '', remoteParticipantIdentity: 'x', sessionExpiresAt: 1 })).toThrow();
  });

  it('compares scopes with or without the connection generation', () => {
    expect(sameScope(testScope(3), testScope(4))).toBe(false);
    expect(sameScope(testScope(3), testScope(4), false)).toBe(true);
    expect(sameScope(testScope(3), { ...testScope(3), binding_epoch: 2 }, false)).toBe(false);
  });
});

class FakeClock implements Clock {
  constructor(public wallMs: number, public monoMs = 0) {}
  wall() { return this.wallMs; }
  mono() { return this.monoMs; }
  advance(ms: number, wallSkew = 0) { this.wallMs += ms + wallSkew; this.monoMs += ms; }
}

describe('decision budget', () => {
  const at = 1_800_000_000_000;
  const timing = (overrides: Partial<Incoming> = {}): Incoming => offer(testScope(), {
    created_at: at, sent_at: at, deadline_at: at + 5000, prepare_deadline_at: at + 4000, remaining_ms: 5000,
    resource_expires_at: at + 600_000, ...overrides,
  });

  it('uses server time despite a host clock hours ahead or behind, including later jumps', () => {
    for (const skew of [-86_400_000, 86_400_000]) {
      const clock = new FakeClock(at + skew);
      const budget = new Budget(clock, timing());
      expect(budget.remaining(true)).toBe(3750);
      expect(budget.serverNow()).toBe(at + 250);
      clock.advance(1000, -2 * skew);
      expect(budget.remaining(true)).toBe(2750);
      expect(budget.serverNow()).toBe(at + 1250);
    }
  });

  it('counts down to the preparation and decision deadlines', () => {
    const clock = new FakeClock(at + 100);
    const budget = new Budget(clock, timing());
    expect(budget.remaining(true)).toBe(3750);
    expect(budget.remaining()).toBe(4750);
    clock.advance(3000);
    expect(budget.remaining(true)).toBe(750);
    clock.advance(1000);
    expect(budget.remaining(true)).toBe(0);
    expect(fault(() => budget.assert(true))).toBe('deadline_exceeded');
    expect(budget.remaining()).toBe(750);
  });

  it('uses the relay remaining time and the monotonic clock, so a wall clock step cannot extend it', () => {
    const clock = new FakeClock(at);
    const budget = new Budget(clock, timing({ remaining_ms: 2500 }));
    expect(budget.remaining()).toBe(2250);
    expect(budget.remaining(true)).toBe(1250);
    // The wall clock jumps back two seconds: the monotonic count still runs out on time.
    clock.advance(1500, -2000);
    expect(budget.remaining(true)).toBe(0);
  });

  it('refuses malformed or impossible windows', () => {
    const clock = new FakeClock(at);
    const bad: Partial<Incoming>[] = [
      { deadline_at: at },
      { deadline_at: at + 11_000, prepare_deadline_at: at + 9000 },
      { prepare_deadline_at: at + 4500 },
      { prepare_deadline_at: at },
      { sent_at: at - 1 },
      { sent_at: at + 5001, remaining_ms: 0 },
      { remaining_ms: 6000 },
      { resource_expires_at: at + 5000 },
      { resource_expires_at: at + 2 * 60 * 60 * 1000 + 1 },
    ];
    for (const overrides of bad) expect(fault(() => new Budget(clock, timing(overrides)))).toBe('invalid_deadline');
  });

  it('does not reject an otherwise valid server window because the host clock differs', () => {
    expect(fault(() => new Budget(new FakeClock(at - 200), timing()))).toBeUndefined();
    expect(fault(() => new Budget(new FakeClock(at - 400), timing()))).toBeUndefined();
    expect(new Budget(new FakeClock(at), timing({ sent_at: at + 5000, remaining_ms: 0 })).remaining()).toBe(0);
  });
});
