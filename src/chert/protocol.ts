import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * Frames of Chert's connector relay, version 1: the same contract as Chert's own command-line client uses for
 * `chert dev`. Frames are JSON text of at most 32 KiB. The schemas are strict: a frame with a field this version does
 * not know is refused rather than half understood.
 */

export const MAX_FRAME_BYTES = 32 * 1024;
/** Payload of the WebSocket ping the relay sends after each successful authority poll. */
export const FRESHNESS_PING = 'chert-authority-v1';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const whole = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const relayScopeSchema = z.strictObject({
  project_id: id,
  line_id: id,
  binding_id: id,
  binding_epoch: whole,
  instance_id: id,
  connection_generation: whole,
  session_mode: z.enum(['byor', 'create-room']).optional(),
});
export type RelayScope = z.infer<typeof relayScopeSchema>;

/** The scope plus the call it is about: every call frame carries it, and every answer repeats it. */
export const ownerSchema = relayScopeSchema.extend({ call_id: id, request_id: id });
export type Owner = z.infer<typeof ownerSchema>;

const header = { v: z.literal(1), message_id: id };

const phoneParty = z.strictObject({ type: z.literal('phone_number'), value: z.string().regex(/^\+[1-9][0-9]{7,14}$/) });
const emailParty = z.strictObject({ type: z.literal('email'), value: z.string().min(3).max(254).regex(/^[^@\s]+@[^@\s]+$/) });
export const callerSchema = z.discriminatedUnion('type', [phoneParty, emailParty]);
export type Caller = z.infer<typeof callerSchema>;

export const incomingSchema = ownerSchema.extend({
  ...header,
  type: z.literal('call.incoming'),
  integration_revision_id: id,
  from: callerSchema.nullable().optional(),
  created_at: whole,
  sent_at: whole,
  deadline_at: whole,
  prepare_deadline_at: whole,
  remaining_ms: whole,
  resource_expires_at: whole,
  media: z.strictObject({ audio: z.literal(true), video: z.boolean() }),
});
export type Incoming = z.infer<typeof incomingSchema>;

/** Every reason code the protocol knows. A decline must carry one of these. */
export const codeSchema = z.enum([
  'agent_unavailable', 'agent_availability_unknown', 'agent_availability_stale',
  'agent_capacity_exhausted', 'agent_draining', 'binding_standby', 'binding_draining',
  'relay_unavailable', 'cleanup_pending', 'journal_unavailable', 'deadline_exceeded',
  'invalid_deadline', 'forbidden', 'stale_generation', 'request_conflict',
  'acceptance_uncertain', 'terminal', 'readiness_invalid', 'preparation_failed',
  'invalid_frame', 'unsupported_protocol', 'frame_too_large', 'transport_failure',
  'not_found', 'binding_conflict', 'health_replay', 'invalid_signature',
  'credentials_invalid', 'application_recovery_missing', 'application_lifecycle_pending', 'mode_mismatch',
]);
export type Code = z.infer<typeof codeSchema>;

const wssUrl = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
});

export const decisionSchema = z.discriminatedUnion('action', [
  ownerSchema.extend({
    ...header,
    type: z.literal('call.decision'),
    action: z.literal('accept'),
    livekit_url: wssUrl,
    participant_token: z.string().min(1).max(16_384),
    remote_participant_identity: z.string().min(1).max(240),
    session_expires_at: whole.optional(),
  }),
  ownerSchema.extend({ ...header, type: z.literal('call.decision'), action: z.literal('decline'), reason: codeSchema }),
]);
export type Decision = z.infer<typeof decisionSchema>;

export const receiptSchema = ownerSchema.extend({
  ...header,
  type: z.literal('decision.committed'),
  action: z.enum(['accept', 'decline']),
  call_version: whole,
  resource_expires_at: whole,
});
export type Receipt = z.infer<typeof receiptSchema>;

export const lifecycleSchema = ownerSchema.extend({
  ...header,
  type: z.literal('call.lifecycle'),
  event_id: id,
  cursor: whole,
  call_version: whole,
  transition: z.enum(['started', 'ended', 'failed']),
});
export type Lifecycle = z.infer<typeof lifecycleSchema>;

export const cancelSchema = ownerSchema.extend({
  ...header,
  type: z.literal('call.cancel'),
  call_version: whole,
  terminal: z.boolean(),
  reason: z.enum(['deadline', 'caller_cancelled', 'revoked', 'superseded', 'terminal']),
});
export type Cancel = z.infer<typeof cancelSchema>;

export const ackSchema = ownerSchema.extend({
  ...header,
  type: z.enum(['lifecycle.ack', 'cancel.ack']),
  event_id: id,
  cursor: whole,
});
export type Ack = z.infer<typeof ackSchema>;

export const welcomeSchema = relayScopeSchema.extend({
  ...header,
  type: z.literal('connection.welcome'),
  role: z.enum(['active', 'standby', 'draining']),
});
export type Welcome = z.infer<typeof welcomeSchema>;

/** Frames the relay sends to a holder. Decisions and acks travel the other way and are refused when received. */
const inboundFrameSchema = z.discriminatedUnion('type', [
  welcomeSchema, incomingSchema, receiptSchema, lifecycleSchema, cancelSchema,
]);
export type InboundFrame = z.infer<typeof inboundFrameSchema>;

/** A protocol failure, named by its code. Its message is the code alone, never frame content. */
export class Fault extends Error {
  constructor(readonly code: Code) {
    super(code);
    this.name = 'Fault';
  }
}

export function parseFrame(raw: string | Buffer): InboundFrame {
  if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) throw new Fault('frame_too_large');
  let value: unknown;
  try {
    value = JSON.parse(raw.toString());
  } catch {
    throw new Fault('invalid_frame');
  }
  if (typeof value === 'object' && value !== null && 'v' in value && value.v !== 1) throw new Fault('unsupported_protocol');
  const parsed = inboundFrameSchema.safeParse(value);
  if (!parsed.success) throw new Fault('invalid_frame');
  return parsed.data;
}

const scopeKeys = Object.keys(relayScopeSchema.shape) as (keyof RelayScope)[];

export function scopeOf(value: RelayScope): RelayScope {
  return relayScopeSchema.parse(Object.fromEntries(scopeKeys.flatMap(k => (value[k] === undefined ? [] : [[k, value[k]]]))));
}

export function ownerOf(value: Owner): Owner {
  return { ...scopeOf(value), call_id: value.call_id, request_id: value.request_id };
}

/** Same binding and instance. With `generation`, also the same connection. */
export function sameScope(a: RelayScope, b: RelayScope, generation = true): boolean {
  return scopeKeys.every(k => (k === 'connection_generation' && !generation) || a[k] === b[k]);
}

export function declineFor(owner: Owner, reason: Code): Decision {
  return { ...ownerOf(owner), v: 1, message_id: randomUUID(), type: 'call.decision', action: 'decline', reason };
}

export interface AcceptFields {
  livekitUrl: string;
  participantToken: string;
  remoteParticipantIdentity: string;
  sessionExpiresAt: number;
}

/** An accept for one offer. Throws when a field would not pass the control plane's own checks. */
export function acceptFor(owner: Owner, fields: AcceptFields): Decision {
  return decisionSchema.parse({
    ...ownerOf(owner), v: 1, message_id: randomUUID(), type: 'call.decision', action: 'accept',
    livekit_url: fields.livekitUrl, participant_token: fields.participantToken,
    remote_participant_identity: fields.remoteParticipantIdentity, session_expires_at: Math.floor(fields.sessionExpiresAt),
  });
}

/** The same decision, answered again for a redelivered offer: it carries that offer's connection and a new id. */
export function rebaseDecision(decision: Decision, owner: Owner): Decision {
  return decisionSchema.parse({ ...decision, ...ownerOf(owner), message_id: randomUUID() });
}

export function lifecycleAck(frame: Lifecycle): Ack {
  return { ...ownerOf(frame), v: 1, message_id: randomUUID(), type: 'lifecycle.ack', event_id: frame.event_id, cursor: frame.cursor };
}

export function cancelAck(frame: Cancel): Ack {
  return { ...ownerOf(frame), v: 1, message_id: randomUUID(), type: 'cancel.ack', event_id: frame.message_id, cursor: 0 };
}

// Deadlines.

export interface Clock {
  /** Wall time in Unix milliseconds: comparable with the frame's times. */
  wall(): number;
  /** Monotonic milliseconds: elapsed time that a wall clock step cannot shorten or stretch. */
  mono(): number;
}

export const systemClock: Clock = { wall: () => Date.now(), mono: () => performance.now() };

/** Chert's decision window is 5 seconds by default and 10 when configured; the Mac worker allows 10. */
export const MAX_DECISION_WINDOW_MS = 10_000;
/** A connector call's resources live at most two hours. */
export const MAX_RESOURCE_MS = 2 * 60 * 60 * 1000;
/** Clock difference tolerated between Chert and this process. */
const MAX_SKEW_MS = 250;

export type OfferTiming = Pick<Incoming, 'created_at' | 'sent_at' | 'deadline_at' | 'prepare_deadline_at' | 'remaining_ms' | 'resource_expires_at'>;

/**
 * How long is left to answer one offer. The offer's own times are checked first: an offer whose window is malformed,
 * longer than the protocol allows, or sent from a clock too far ahead is refused with `invalid_deadline`. The time left
 * is the smaller of the wall time to the deadline and the relay's `remaining_ms` measured on the monotonic clock, so a
 * skewed or stepped wall clock can only shorten it.
 */
export class Budget {
  private readonly startedMono: number;
  private readonly cap: number;
  private readonly prepareCap: number;

  constructor(private readonly clock: Clock, private readonly timing: OfferTiming) {
    if (!validTiming(timing, clock.wall())) throw new Fault('invalid_deadline');
    const now = clock.wall();
    this.startedMono = clock.mono();
    const inFlight = Math.max(0, now - timing.sent_at);
    this.cap = Math.max(0, Math.min(timing.deadline_at - now, timing.remaining_ms - inFlight));
    this.prepareCap = Math.max(0, Math.min(timing.prepare_deadline_at - now, this.cap - (timing.deadline_at - timing.prepare_deadline_at)));
  }

  /** Milliseconds left to the decision deadline, or with `prepare` to the preparation deadline. Never negative. */
  remaining(prepare = false): number {
    const wallLeft = (prepare ? this.timing.prepare_deadline_at : this.timing.deadline_at) - this.clock.wall();
    const monoLeft = (prepare ? this.prepareCap : this.cap) - Math.max(0, this.clock.mono() - this.startedMono);
    return Math.max(0, Math.min(wallLeft, monoLeft));
  }

  assert(prepare = false): void {
    if (this.remaining(prepare) <= 0) throw new Fault('deadline_exceeded');
  }
}

function validTiming(t: OfferTiming, now: number): boolean {
  const values = [t.created_at, t.sent_at, t.deadline_at, t.prepare_deadline_at, t.remaining_ms, t.resource_expires_at];
  if (!values.every(Number.isFinite)) return false;
  if (t.deadline_at <= t.created_at || t.deadline_at - t.created_at > MAX_DECISION_WINDOW_MS) return false;
  if (t.prepare_deadline_at <= t.created_at || t.prepare_deadline_at > t.created_at + MAX_DECISION_WINDOW_MS - 1000) return false;
  if (t.deadline_at - t.prepare_deadline_at < 1000) return false;
  if (t.sent_at < t.created_at || t.sent_at - now > MAX_SKEW_MS) return false;
  if (t.remaining_ms < 0 || t.remaining_ms > t.deadline_at - t.sent_at) return false;
  // The room must outlive the answer, and nothing of a call may outlive two hours.
  return t.resource_expires_at > t.deadline_at && t.resource_expires_at <= t.created_at + MAX_RESOURCE_MS;
}
