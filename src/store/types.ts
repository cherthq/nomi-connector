import type { AnalyticsInput, AnalyticsRow } from '../analytics.js';
/**
 * The connector's durable state. One binding ties one Chert project and line, one verified owner phone, and one Nomi.
 * Secrets and message bodies are stored sealed (see seal.ts); the store never sees a plain credential.
 */

/**
 * - `setup`: the person is still going through setup.
 * - `ready`: texts and calls are served.
 * - `needs_attention`: a credential or the line needs the person's action; `reason` says which. No new work starts.
 * - `disconnected`: the person disconnected. Credentials are removed; the row stays as a record.
 */
export type BindingState = 'setup' | 'ready' | 'needs_attention' | 'disconnected';

/** Why a binding needs attention. Shown to the person as a sentence, never as the code alone. */
export type AttentionReason =
  | 'nomi_key_invalid' | 'nomi_missing' | 'chert_login_expired' | 'chert_key_invalid' | 'line_unavailable' | 'line_taken';

/** Names of the sealed fields of a binding. Each is sealed with `fieldAad(binding.id, name)`. */
export type SecretName =
  | 'nomi_api_key'      // the person's Nomi API key
  | 'chert_login'       // the ftu_ command-line credential from Chert's browser sign-in (30 days)
  | 'chert_grant'       // sealed, rotating Nomi authorization; presence disables legacy credential fallback
  | 'chert_api_key'     // the ftk_ project API key (shared messages)
  | 'owner_phone'       // the verified owner phone, E.164
  | 'connector_connection' // the ftc_ connection credential of the connector binding
  | 'connector_recovery';  // the ftc_ recovery credential of the connector binding

export interface Binding {
  id: string;
  state: BindingState;
  reason: AttentionReason | null;
  chertProjectId: string | null;
  chertLineId: string | null;
  /** The line's number, shown in setup and on the status page. Not secret: it is the number people text. */
  lineNumber: string | null;
  /** Last four digits of the owner phone, to match `masked_recipient` in Chert's message list. */
  ownerLast4: string | null;
  nomiId: string | null;
  nomiName: string | null;
  /** Null preserves Automatic. An explicit stock voice applies from the next call. */
  voiceChoice: string | null;
  /** When the Chert sign-in credential runs out. */
  chertLoginExpiresAt: Date | null;
  /** The connector binding that holds the line for calls, and its scope as Chert returned it. */
  connectorBindingId: string | null;
  connectorScope: Record<string, unknown> | null;
  /** Inbound texts created before this time are history, not work. Set when the binding becomes ready. */
  messagesSince: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type BindingPatch = Partial<Omit<Binding, 'id' | 'createdAt' | 'updatedAt'>>;

/**
 * One inbound text and what became of it. The states move forward only:
 *
 *   queued -> nomi_pending -> reply_pending -> replied
 *                          \-> nomi_uncertain (Nomi may hold it; never resent)
 *   queued -> failed | expired | skipped
 *   reply_pending -> reply_unknown (Chert could not say whether it sent; never resent with a new key)
 *
 * `nomi_pending` is written before the request to Nomi. A process that stops mid-request leaves it there, and on start
 * it becomes `nomi_uncertain`, because Nomi may have taken the message.
 */
export type InboundState =
  | 'queued' | 'nomi_pending' | 'nomi_uncertain' | 'reply_pending' | 'replied' | 'reply_unknown' | 'failed' | 'expired' | 'skipped';

export interface InboundMessage {
  bindingId: string;
  /** Chert's message id: the deduplication key. */
  chertMessageId: string;
  chertCreatedAt: Date;
  state: InboundState;
  /** Sealed message text while it is still needed (until Nomi took it). */
  textSealed: string | null;
  /** Sealed reply text while it is still needed (until Chert took it). */
  replySealed: string | null;
  /** Chert's id and state for the reply we sent. */
  replyChertId: string | null;
  replyChertState: string | null;
  /** A short code for a failure or a notice that was sent instead of a Nomi reply. */
  outcome: string | null;
  attempts: number;
  /** Do not try again before this time (busy and rate limit back-off). */
  notBefore: Date | null;
  receivedAt: Date;
  updatedAt: Date;
}

export type InboundPatch = Partial<Pick<InboundMessage,
  'state' | 'textSealed' | 'replySealed' | 'replyChertId' | 'replyChertState' | 'outcome' | 'attempts' | 'notBefore'>>;

/** How many inbound texts share one state, outcome and Chert reply state. Codes and counts only, for the operator. */
export interface InboundTally {
  state: InboundState;
  outcome: string | null;
  replyChertState: string | null;
  count: number;
}

export type CallState = 'offered' | 'declined' | 'accepted' | 'active' | 'ended' | 'failed';

export interface CallRecord {
  bindingId: string;
  callId: string;
  state: CallState;
  /** Decline reason or end reason, as a code. */
  reason: string | null;
  room: string | null;
  offeredAt: Date;
  decidedAt: Date | null;
  bridgeReadyAt: Date | null;
  endedAt: Date | null;
  /** Number of Nomi turns in the call, and timings in milliseconds; no words. */
  metrics: Record<string, number>;
}

export type CallPatch = Partial<Omit<CallRecord, 'bindingId' | 'callId' | 'offeredAt'>>;

/** A setup in progress, tied to one browser by a signed cookie. */
export interface SetupSession {
  id: string;
  bindingId: string;
  /** Sealed device code of a pending Chert sign-in. */
  deviceCodeSealed: string | null;
  /** Keyed digest of the pairing code the person texts from their phone. */
  pairingDigest: string | null;
  pairingExpiresAt: Date | null;
  /** Sealed trial line request (Chert onboarding id, its state and the idempotency key), so a reload resumes it. */
  onboardingSealed: string | null;
  /**
   * When this session proved the paired phone: by pairing it, or by a code texted from it after signing in again.
   * Until then a session of a paired binding sees its status and may disconnect, but changes nothing.
   */
  phoneVerifiedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

export type SetupSessionPatch = Partial<Pick<SetupSession,
  'deviceCodeSealed' | 'pairingDigest' | 'pairingExpiresAt' | 'onboardingSealed' | 'phoneVerifiedAt' | 'expiresAt'>>;

export interface Store {
  recordAnalytics(input: AnalyticsInput): Promise<void>;
  listAnalytics(since: Date, limit: number): Promise<AnalyticsRow[]>;
  pruneAnalytics(before: Date): Promise<void>;
  migrate(): Promise<void>;
  close(): Promise<void>;

  createBinding(): Promise<Binding>;
  getBinding(id: string): Promise<Binding | undefined>;
  updateBinding(id: string, patch: BindingPatch): Promise<Binding>;
  /** Bindings in any of the given states. */
  listBindings(states: BindingState[]): Promise<Binding[]>;

  getSecret(bindingId: string, name: SecretName): Promise<string | undefined>;
  /** Stores a sealed value; `null` removes it. */
  setSecret(bindingId: string, name: SecretName, sealed: string | null): Promise<void>;
  /** Removes every secret of a binding (disconnect). */
  clearSecrets(bindingId: string): Promise<void>;
  /**
   * Replaces a sealed value only while it still equals `expected`. Used to seal a value again under a newer key without
   * bringing back a value that a disconnect removed, or overwriting a key the person just replaced.
   */
  replaceSecret(bindingId: string, name: SecretName, expected: string, sealed: string): Promise<boolean>;

  /** Inserts the message when its id is new. Returns false when it was already known. */
  insertInbound(message: Omit<InboundMessage, 'receivedAt' | 'updatedAt'>): Promise<boolean>;
  getInbound(bindingId: string, chertMessageId: string): Promise<InboundMessage | undefined>;
  /** Moves a message only when it is still in `from`. Returns the new row, or undefined when another writer moved it. */
  transitionInbound(bindingId: string, chertMessageId: string, from: InboundState[], patch: InboundPatch): Promise<InboundMessage | undefined>;
  /** Messages of a binding in the given states, oldest Chert time first. */
  listInbound(bindingId: string, states: InboundState[], limit: number): Promise<InboundMessage[]>;
  /** Every message in a state, across bindings (start-up recovery). */
  listInboundInState(state: InboundState): Promise<InboundMessage[]>;
  /** The message of a binding whose reply Chert knows by `replyChertId`, to read the reply's delivery state back. */
  findInboundByReply(bindingId: string, replyChertId: string): Promise<InboundMessage | undefined>;

  /**
   * Claims the right to send a connector notice of `kind` to a binding's owner: true, and `at` recorded, when the last
   * one of that kind was sent at or before `quietSince` (or never). False means a notice of that kind went out recently.
   */
  claimNotice(bindingId: string, kind: string, at: Date, quietSince: Date): Promise<boolean>;
  /** Takes back the claim made at `at` when its notice was certainly not sent, so the next case may send one. */
  releaseNotice(bindingId: string, kind: string, at: Date): Promise<void>;

  upsertCall(record: CallRecord): Promise<void>;
  getCall(bindingId: string, callId: string): Promise<CallRecord | undefined>;
  updateCall(bindingId: string, callId: string, patch: CallPatch): Promise<CallRecord | undefined>;
  /** Calls not yet ended (start-up recovery). */
  listOpenCalls(): Promise<CallRecord[]>;

  createSetupSession(bindingId: string, expiresAt: Date): Promise<SetupSession>;
  getSetupSession(id: string): Promise<SetupSession | undefined>;
  updateSetupSession(id: string, patch: SetupSessionPatch): Promise<SetupSession>;
  deleteSetupSession(id: string): Promise<void>;
  findSetupSessionByPairing(pairingDigest: string): Promise<SetupSession | undefined>;

  // Operations: read-only queries for the readiness check and the operator view.

  /** Resolves when the store answers a trivial query (readiness). */
  ping(): Promise<void>;
  /** Inbound texts journaled at or after `since`, counted by state, outcome and Chert reply state. */
  tallyInboundSince(since: Date): Promise<InboundTally[]>;
  /** Calls offered at or after `since`, newest first, at most `limit`. */
  listCallsSince(since: Date, limit: number): Promise<CallRecord[]>;
}
