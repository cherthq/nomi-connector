import { randomUUID } from 'node:crypto';
import { TypingSession } from './typing.js';
import { CHERT_MAX_TEXT, ChertError, last4, type ChertControl, type SharedMessage } from '../chert/control.js';
import type { Logger } from '../log.js';
import { NomiError, type NomiClient } from '../nomi/client.js';
import { SealError } from '../seal.js';
import type { Binding, InboundMessage, Store } from '../store/types.js';
import type { Companions } from './companion.js';
import type { Secrets } from './secrets.js';

/**
 * The iMessage loop of one binding. On Shared and trial lines Chert has no webhook: the connector reads the project's
 * newest 50 messages and acts on each new inbound text from the owner phone.
 *
 * Exactly-once toward Nomi is the point of the journal. A text is recorded `queued` when first seen, moved to
 * `nomi_pending` before the request leaves, and to `reply_pending` with the reply sealed once Nomi answers. A process
 * that stops in `nomi_pending` cannot know whether Nomi took the message, so on start that row becomes `nomi_uncertain`
 * and is never sent again. The reply is sent with an idempotency key derived from the inbound message, so resending it
 * after a lost answer cannot send it twice.
 */

export interface NomiHandle {
  client: NomiClient;
  nomiId: string;
  nomiName: string;
}

export interface MessageLoopDeps {
  store: Store;
  secrets: Secrets;
  control: ChertControl;
  companions: Companions;
  log: Logger;
  /** The binding's Nomi, or undefined when its key or choice is missing. */
  nomiFor(binding: Binding): Promise<NomiHandle | undefined>;
  /** Setup's pairing check for a binding still in setup. True when the text paired the phone. */
  tryPair(bindingId: string, message: { id: string; text: string | null; maskedRecipient: string | null; createdAt: Date }): Promise<boolean>;
  /** Setup's check for a code that proves the owner phone to a page of a ready binding. True: the text is not for Nomi. */
  tryConfirm?(bindingId: string, message: { id: string; text: string | null; maskedRecipient: string | null; createdAt: Date }): Promise<boolean>;
  /** Tells the supervisor a binding changed state. */
  bindingChanged(bindingId: string): void;
  now?: () => number;
  /** A number in [0, 1) for spreading reads over time; tests pass a fixed one. */
  random?: () => number;
  /** The connector's own address, for notices that ask the person to reconnect. */
  publicOrigin: string;
}

/**
 * How often a loop reads Chert's list. A conversation in progress is read fast, so a reply follows a text closely;
 * a binding that stays quiet is read less often, so idle bindings cost Chert and the connector little. A setup waiting
 * for its pairing text stays fast. No tier is ever slower than the configured interval would be, or faster than fast.
 */
export const POLL_FAST_MS = 1_000;
/** Fast for this long after the last text in or out. */
export const POLL_FAST_FOR_MS = 2 * 60_000;
export const POLL_QUIET_MS = 5_000;
/** Quiet tier after this long without a text in or out. */
export const POLL_QUIET_AFTER_MS = 5 * 60_000;
export const POLL_IDLE_MS = 10_000;
/** Idle tier after this long without a text in or out. */
export const POLL_IDLE_AFTER_MS = 60 * 60_000;
const DEFAULT_POLL_MS = 2_000;
/**
 * After a failed list read the next read waits a random time in the upper half of a window that doubles from twice the
 * normal interval up to this cap, so a struggling Chert is not read every tick and loops do not retry in step. A
 * Retry-After from Chert is a floor. The first success returns the loop to its normal cadence.
 */
export const READ_BACKOFF_CAP_MS = 60_000;

/** Texts older than this when their turn comes are not passed to Nomi: the conversation has moved on. */
export const MAX_QUEUE_AGE_MS = 30 * 60_000;
/** Busy and rate-limit retries before giving up on one text. */
export const MAX_NOMI_ATTEMPTS = 12;
/** Send retries with the same key before a reply's fate is reported unknown. */
export const MAX_REPLY_ATTEMPTS = 6;
/** A reply longer than one Chert text goes out as at most this many texts. */
export const MAX_REPLY_PARTS = 3;
/** A notice of one kind goes to a binding's owner at most once in this time; later cases are journaled without a text. */
export const NOTICE_QUIET_MS = 30 * 60_000;

/** The kinds of connector notice. Each kind has its own quiet window. */
export type NoticeKind = 'busy' | 'quota' | 'key_invalid' | 'nomi_missing' | 'too_long' | 'unsupported' | 'no_answer' | 'rejected';

const backoff = (attempt: number, base: number, cap: number) => Math.min(cap, base * 2 ** Math.max(0, attempt - 1));

/** Chert's send states (`pending`, `dispatching`, `sent`, `unknown`, `cancelled`); anything else shaped like one is kept too. */
const DELIVERY_STATE = /^[a-z_]{1,32}$/;
/** States after which Chert does no more work on a send. */
const FINAL_DELIVERY = new Set(['sent', 'unknown', 'cancelled']);

/** A sentence end, possibly closed by quotes or brackets, at the end of the text before a candidate cut. */
const SENTENCE_END = /[.!?…]["'”’)\]]*$/;

/**
 * Splits a reply that is longer than one Chert text into at most `maxParts` texts. A part ends at the latest paragraph
 * break in its second half, else at the latest sentence end there, else at the latest space, so no word is cut; only a
 * run of text with no space at all is cut at the limit, and never inside a surrogate pair. A reply too long for every
 * part ends its last part at a boundary with an ellipsis. A reply within the limit is returned as it is.
 */
export function splitReply(text: string, limit = CHERT_MAX_TEXT, maxParts = MAX_REPLY_PARTS): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit && parts.length < maxParts - 1) {
    const cut = cutPoint(rest, limit);
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > limit) rest = `${rest.slice(0, cutPoint(rest, limit - 1)).trimEnd()}…`;
  if (rest) parts.push(rest);
  return parts;
}

/** The length of the next part: the text before a whitespace character at or below `limit`, chosen as splitReply says. */
function cutPoint(text: string, limit: number): number {
  const floor = Math.floor(limit / 2);
  let sentence = 0;
  let word = 0;
  for (let p = Math.min(limit, text.length - 1); p > 0; p -= 1) {
    if (p < floor && word) break;
    const c = text[p]!;
    if (!/\s/.test(c)) continue;
    if (p >= floor && (c === '\n' || c === '\r')) return p;
    if (!sentence && p >= floor && SENTENCE_END.test(text.slice(Math.max(0, p - 4), p))) sentence = p;
    if (!word) word = p;
  }
  if (sentence) return sentence;
  if (word) return word;
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

export class MessageLoop {
  private polling = false;
  private draining = false;
  private wake: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;
  private typing: TypingSession | undefined;
  private typingCleanup: Promise<void> = Promise.resolve();
  private normalMs = DEFAULT_POLL_MS;
  /** When a text last came in or went out; the cadence follows it. A new loop starts at the normal cadence. */
  private lastActivity: number;
  /** Failed list reads in a row, and the wait chosen after the last one. */
  private readFailures = 0;
  private retryDelayMs = 0;
  /** Ids already offered to pairing while the binding is in setup; setup texts are not journaled. */
  private readonly seenInSetup = new Set<string>();
  /** Chert's delivery state of each outbound text in the last list read, so the journal is read only on a change. */
  private readonly outboundStates = new Map<string, string>();
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: MessageLoopDeps, private binding: Binding) {
    this.unsubscribe = deps.companions.get(binding.id).onCallEnded(() => this.drainSafely());
    this.lastActivity = this.now() - POLL_FAST_FOR_MS;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private random(): number {
    return this.deps.random ? this.deps.random() : Math.random();
  }

  /**
   * Starts reading Chert's list on the loop's own timer, at the cadence pollDelayMs gives around `normalMs` (the
   * configured interval). The first read waits a random part of one interval, so loops started together after a
   * restart do not all read at once.
   */
  start(normalMs: number): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.normalMs = normalMs;
    this.schedule(Math.floor(this.random() * this.pollDelayMs()));
  }

  stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.wake);
    clearTimeout(this.pollTimer);
    this.unsubscribe();
    return this.stopTyping();
  }

  /** How long the loop waits before its next read of Chert's list. */
  pollDelayMs(): number {
    if (this.readFailures > 0) return this.retryDelayMs;
    const fast = Math.min(POLL_FAST_MS, this.normalMs);
    if (this.binding.state === 'setup') return fast;
    const quiet = this.now() - this.lastActivity;
    if (quiet < POLL_FAST_FOR_MS) return fast;
    if (quiet < POLL_QUIET_AFTER_MS) return this.normalMs;
    if (quiet < POLL_IDLE_AFTER_MS) return Math.max(this.normalMs, POLL_QUIET_MS);
    return Math.max(this.normalMs, POLL_IDLE_MS);
  }

  /** A text came in or went out: read fast for a while. */
  private touch(): void {
    this.lastActivity = this.now();
  }

  private schedule(ms: number): void {
    clearTimeout(this.pollTimer);
    if (this.stopped) return;
    this.pollTimer = setTimeout(() => void this.tick(), ms);
    this.pollTimer.unref?.();
  }

  /** One timed read. Answering runs on its own, so a slow Nomi reply does not hold up the next read. */
  private async tick(): Promise<void> {
    try {
      if (await this.read()) this.drain().catch(error => this.deps.log.error('poll_failed', { binding_id: this.binding.id, error }));
    } catch (error) {
      this.deps.log.error('poll_failed', { binding_id: this.binding.id, error });
    }
    this.schedule(this.pollDelayMs());
  }

  /** Reads Chert's message list once, journals new owner texts, then answers what is due. */
  async pollOnce(): Promise<void> {
    if (await this.read()) await this.drain();
  }

  /** Reads the list once and journals new owner texts. True when the binding is ready and the list was read. */
  private async read(): Promise<boolean> {
    if (this.polling || this.stopped) return false;
    this.polling = true;
    try {
      const binding = await this.deps.store.getBinding(this.binding.id);
      if (!binding || !['setup', 'ready'].includes(binding.state)) return false;
      this.binding = binding;
      const apiKey = await this.deps.secrets.get(binding.id, 'chert_api_key');
      if (!apiKey || !binding.chertProjectId || !binding.ownerLast4) return false;
      let items: SharedMessage[];
      try {
        items = await this.deps.control.listSharedMessages(apiKey, binding.chertProjectId);
      } catch (error) {
        await this.onChertFailure(error, 'poll');
        return false;
      }
      if (this.readFailures > 0) {
        this.deps.log.info('chert_read_recovered', { binding_id: binding.id, failures: this.readFailures });
        this.readFailures = 0;
      }
      const fresh = items
        .filter(m => m.direction === 'inbound')
        .filter(m => !binding.chertLineId || !m.line_id || m.line_id === binding.chertLineId)
        .filter(m => m.masked_recipient && last4(m.masked_recipient) === binding.ownerLast4)
        .map(m => ({ ...m, at: new Date(m.created_at) }))
        .filter(m => !Number.isNaN(m.at.getTime()))
        .sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
      if (binding.state === 'setup') {
        for (const m of fresh) {
          if (this.seenInSetup.has(m.id)) continue;
          this.seenInSetup.add(m.id);
          if (await this.deps.tryPair(binding.id, { id: m.id, text: m.text ?? null, maskedRecipient: m.masked_recipient ?? null, createdAt: m.at })) {
            this.touch(); // the first real text usually follows the pairing closely
            this.deps.bindingChanged(binding.id);
            return false;
          }
        }
        return false;
      }
      const since = binding.messagesSince?.getTime() ?? Number.POSITIVE_INFINITY;
      let added = 0;
      for (const m of fresh) {
        if (m.at.getTime() <= since) continue;
        const text = m.text?.trim() ? m.text : null;
        if (text !== null && await this.deps.tryConfirm?.(binding.id, { id: m.id, text, maskedRecipient: m.masked_recipient ?? null, createdAt: m.at })) {
          await this.deps.store.insertInbound({ bindingId: binding.id, chertMessageId: m.id, chertCreatedAt: m.at, state: 'skipped', textSealed: null,
            replySealed: null, replyChertId: null, replyChertState: null, outcome: 'owner_confirmed', attempts: 0, notBefore: null });
          continue;
        }
        const inserted = await this.deps.store.insertInbound({
          bindingId: binding.id, chertMessageId: m.id, chertCreatedAt: m.at, state: 'queued',
          textSealed: text === null ? null : this.deps.secrets.sealBody(binding.id, m.id, 'text', text),
          replySealed: null, replyChertId: null, replyChertState: null, outcome: null, attempts: 0, notBefore: null,
        });
        if (inserted) added += 1;
      }
      if (added) {
        this.touch();
        this.deps.log.info('texts_received', { binding_id: binding.id, count: added });
      }
      await this.readBackStates(binding, items);
      return true;
    } catch(error) {
      await this.onChertFailure(error,'poll');return false;
    } finally {
      this.polling = false;
    }
  }

  /**
   * Copies Chert's delivery state of the replies we sent (matched by the Chert id stored with each) into the journal, so
   * the operator view can count sent against unknown. A final state never goes back to an earlier one, and no state,
   * `unknown` included, makes the loop send anything again.
   */
  private async readBackStates(binding: Binding, items: SharedMessage[]): Promise<void> {
    const { store, log } = this.deps;
    const listed = new Set<string>();
    for (const m of items) {
      if (m.direction !== 'outbound' || !m.state || !DELIVERY_STATE.test(m.state)) continue;
      if (binding.chertLineId && m.line_id && m.line_id !== binding.chertLineId) continue;
      listed.add(m.id);
      if (this.outboundStates.get(m.id) === m.state) continue;
      const row = await store.findInboundByReply(binding.id, m.id);
      const backwards = FINAL_DELIVERY.has(row?.replyChertState ?? '') && !FINAL_DELIVERY.has(m.state);
      if (row && row.replyChertState !== m.state && !backwards) {
        await store.transitionInbound(binding.id, row.chertMessageId, [row.state], { replyChertState: m.state });
        log.info('reply_state', { binding_id: binding.id, message_id: row.chertMessageId, state: m.state });
      }
      this.outboundStates.set(m.id, m.state);
    }
    for (const id of this.outboundStates.keys()) if (!listed.has(id)) this.outboundStates.delete(id);
  }

  /**
   * Runs a drain from a timer or an event, where nobody awaits it. A failure (a store error, a lost answer) is logged
   * and the next poll tries again; it must never become an unhandled rejection, which would stop the process.
   */
  private drainSafely(): void {
    this.drain().catch(error => this.deps.log.error('drain_failed', { binding_id: this.binding.id, error }));
  }

  /** Answers due texts in Chert order. Stops at the first one that must wait, so order is kept. */
  async drain(): Promise<void> {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      for (;;) {
        if (this.stopped) return;
        const companion = this.deps.companions.get(this.binding.id);
        const binding = await this.deps.store.getBinding(this.binding.id);
        if (!binding || binding.state !== 'ready') return;
        this.binding = binding;
        // During a call, new texts wait for it to end; a reply Nomi already gave is still delivered.
        const [next] = await this.deps.store.listInbound(binding.id, companion.activeCall ? ['reply_pending'] : ['queued', 'reply_pending'], 1);
        if (!next) return;
        const waitMs = next.notBefore ? next.notBefore.getTime() - this.now() : 0;
        if (waitMs > 0) {
          clearTimeout(this.wake);
          this.wake = setTimeout(() => this.drainSafely(), Math.min(waitMs, 60_000));
          this.wake.unref?.();
          return;
        }
        const progressed = next.state === 'reply_pending'
          ? await this.deliver(binding, next)
          : await companion.run(() => this.answer(binding, next));
        if (!progressed) return;
      }
    } finally {
      this.draining = false;
      void this.stopTyping();
    }
  }

  /** Sends one queued text to Nomi. Returns false when the loop should stop for now. */
  private async answer(binding: Binding, message: InboundMessage): Promise<boolean> {
    const { store, secrets, log } = this.deps;
    const id = { binding_id: binding.id, message_id: message.chertMessageId };
    if (this.deps.companions.get(binding.id).activeCall) return false;
    if (this.now() - message.chertCreatedAt.getTime() > MAX_QUEUE_AGE_MS) {
      await store.transitionInbound(binding.id, message.chertMessageId, ['queued'], { state: 'expired', outcome: 'stale', textSealed: null });
      log.warn('text_expired', id);
      return true;
    }
    if (message.textSealed === null) {
      await store.transitionInbound(binding.id, message.chertMessageId, ['queued'], { state: 'skipped', outcome: 'unsupported_content' });
      await this.notice(binding, message.chertMessageId, 'unsupported', `Only text reaches ${binding.nomiName ?? 'your Nomi'} for now. Photos, files and reactions are not passed on.`);
      return true;
    }
    const nomi = await this.deps.nomiFor(binding);
    if (!nomi) {
      await this.needsAttention(binding, 'nomi_key_invalid');
      return false;
    }
    const text = await this.openOrFail(binding, message, 'text', message.textSealed);
    if (text === undefined) return true;
    const pending = await store.transitionInbound(binding.id, message.chertMessageId, ['queued'],
      { state: 'nomi_pending', attempts: message.attempts + 1, notBefore: null });
    if (!pending) return true; // another writer moved it
    const started = this.now();
    this.startTyping(binding);
    try {
      const result = await nomi.client.chat(nomi.nomiId, text);
      await store.transitionInbound(binding.id, message.chertMessageId, ['nomi_pending'], {
        state: 'reply_pending', textSealed: null, attempts: 0,
        replySealed: secrets.sealBody(binding.id, message.chertMessageId, 'reply', result.replyMessage.text),
      });
      log.info('nomi_replied', { ...id, nomi_ms: this.now() - started });
      return true;
    } catch (error) {
      void this.stopTyping();
      if (!(error instanceof NomiError)) throw error;
      return this.onNomiFailure(binding, message, pending.attempts, error, nomi.nomiName);
    }
  }

  /** Starts independently of the text journal. No capability or indicator failure can delay a reply. */
  private startTyping(binding: Binding): void {
    const prior = this.stopTyping();
    if (this.stopped || !binding.chertProjectId || !binding.chertLineId) return;
    const { control, secrets, store, log } = this.deps;
    const project = binding.chertProjectId;
    const line = binding.chertLineId;
    const typingId = randomUUID();
    let sequence = 0;
    let attempted = false;
    let target: { token: string; recipient: string } | undefined;
    const session = new TypingSession(async (on, signal) => {
      if (on) {
        // A previous answer's final stop must finish before this answer can start an indicator.
        await prior;
        signal.throwIfAborted();
        const current = await store.getBinding(binding.id);
        signal.throwIfAborted();
        if (!session.active || this.stopped || current?.state !== 'ready' || current.chertProjectId !== project || current.chertLineId !== line) return false;
        if (!target) {
          const token = await secrets.get(binding.id, 'chert_api_key');
          const recipient = await secrets.get(binding.id, 'owner_phone');
          signal.throwIfAborted();
          if (!session.active || !token || !recipient) return false;
          target = { token, recipient };
          const capabilities = await control.sharedMessageCapabilities(token, project, { lineId: line, recipient }, signal);
          signal.throwIfAborted();
          if (!session.active || !capabilities.typing) return false;
        }
        attempted = true;
      }
      if (!target || !attempted) return;
      signal.throwIfAborted();
      await control.setSharedTyping(target.token, project, {
        lineId: line, recipient: target.recipient, typingId, sequence: sequence++, state: on ? 'typing' : 'stopped',
      }, signal);
    }, () => log.warn('typing_failed', { binding_id: binding.id }));
    this.typing = session;
    session.start();
  }

  private stopTyping(): Promise<void> {
    const typing = this.typing;
    this.typing = undefined;
    if (typing) this.typingCleanup = Promise.all([this.typingCleanup, typing.stop()]).then(() => undefined);
    return this.typingCleanup;
  }

  private async onNomiFailure(binding: Binding, message: InboundMessage, attempts: number, error: NomiError, name: string): Promise<boolean> {
    const { store, log } = this.deps;
    const ids = { binding_id: binding.id, message_id: message.chertMessageId, kind: error.kind, type: error.type };
    const move = (patch: Parameters<Store['transitionInbound']>[3]) => store.transitionInbound(binding.id, message.chertMessageId, ['nomi_pending'], patch);
    log.warn('nomi_failed', ids);
    switch (error.kind) {
      case 'busy':
      case 'rate_limited': {
        if (attempts >= MAX_NOMI_ATTEMPTS) {
          await move({ state: 'failed', outcome: `nomi_${error.kind}`, textSealed: null });
          await this.notice(binding, message.chertMessageId, 'busy', `${name} stayed busy, so this text was not passed on. Send it again in a minute.`);
          return true;
        }
        const wait = error.kind === 'busy' ? backoff(attempts, 3_000, 60_000) : backoff(attempts, 15_000, 300_000);
        await move({ state: 'queued', notBefore: new Date(this.now() + wait) });
        return true; // drain() sees notBefore and waits, keeping order
      }
      case 'quota_exhausted':
        await move({ state: 'failed', outcome: 'nomi_quota', textSealed: null });
        // Nomi gives no reset time today, so the notice stays general rather than guessing one.
        await this.notice(binding, message.chertMessageId, 'quota', `${name} has reached today's message limit on your Nomi plan. Texts work again when it resets.`);
        return true;
      case 'too_long':
        await move({ state: 'failed', outcome: 'too_long', textSealed: null });
        await this.notice(binding, message.chertMessageId, 'too_long', `That text is too long for Nomi: 400 characters on a free Nomi plan, 800 with a subscription. Send it in shorter parts.`);
        return true;
      case 'unauthorized':
      case 'not_found':
        // Not taken by Nomi: the text stays queued and is answered once the person reconnects Nomi.
        await move({ state: 'queued', attempts: Math.max(0, attempts - 1) });
        await this.needsAttention(binding, error.kind === 'unauthorized' ? 'nomi_key_invalid' : 'nomi_missing', message.chertMessageId);
        return false;
      case 'no_reply':
      case 'uncertain':
        await move({ state: 'nomi_uncertain', outcome: error.kind, textSealed: null });
        await this.notice(binding, message.chertMessageId, 'no_answer', `${name} did not answer in time. Your text may have reached ${name}; any reply shows in the Nomi app.`);
        return true;
      default:
        await move({ state: 'failed', outcome: 'nomi_rejected', textSealed: null });
        await this.notice(binding, message.chertMessageId, 'rejected', `Nomi did not accept that text. Try again, or check the Nomi app.`);
        return true;
    }
  }

  /**
   * Opens a journaled text or reply. One that cannot be opened (a seal key that is gone, a damaged row) fails its row,
   * before anything reaches Nomi or Chert, so it cannot hold up every later text of the binding.
   */
  private async openOrFail(binding: Binding, message: InboundMessage, role: 'text' | 'reply', sealed: string): Promise<string | undefined> {
    try {
      return this.deps.secrets.openBody(binding.id, message.chertMessageId, role, sealed);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      await this.deps.store.transitionInbound(binding.id, message.chertMessageId, [message.state],
        { state: 'failed', outcome: 'unreadable', textSealed: null, replySealed: null });
      this.deps.log.error('journal_unreadable', { binding_id: binding.id, message_id: message.chertMessageId, role });
      return undefined;
    }
  }

  /**
   * Sends a reply that Nomi gave, with the key derived from the inbound text. A reply longer than one Chert text goes as
   * parts in order, each with that key plus its number; a retry sends every part again with the same keys, so Chert
   * drops the parts it already has and nothing is sent twice. The journal keeps the last part's Chert id and state.
   */
  private async deliver(binding: Binding, message: InboundMessage): Promise<boolean> {
    const { store, secrets, control, log } = this.deps;
    const ids = { binding_id: binding.id, message_id: message.chertMessageId };
    let apiKey:string|undefined;
    try {apiKey=await secrets.get(binding.id,'chert_api_key');}
    catch(error){await this.onChertFailure(error,'send');return false;}
    const phone = await secrets.get(binding.id, 'owner_phone');
    if (!apiKey || !phone || !binding.chertProjectId || !binding.chertLineId || !message.replySealed) {
      await this.needsAttention(binding, 'chert_key_invalid');
      return false;
    }
    const reply = await this.openOrFail(binding, message, 'reply', message.replySealed);
    if (reply === undefined) return true;
    const parts = splitReply(reply);
    const key = `nomi-reply-${binding.id}-${message.chertMessageId}`;
    try {
      let sent: { id: string; state: string } | undefined;
      for (const [index, text] of parts.entries()) {
        void this.stopTyping();
        sent = await control.sendSharedMessage(apiKey, binding.chertProjectId,
          { lineId: binding.chertLineId, recipient: phone, text }, parts.length === 1 ? key : `${key}-${index + 1}`);
      }
      await store.transitionInbound(binding.id, message.chertMessageId, ['reply_pending'],
        { state: 'replied', replySealed: null, replyChertId: sent!.id, replyChertState: sent!.state, notBefore: null });
      this.touch();
      log.info('reply_sent', { ...ids, state: sent!.state, parts: parts.length });
      return true;
    } catch (error) {
      if (!(error instanceof ChertError)) throw error;
      const attempts = message.attempts + 1;
      log.warn('reply_failed', { ...ids, kind: error.kind, code: error.code, attempts });
      if (error.kind === 'unauthorized') {
        await this.needsAttention(binding, 'chert_key_invalid');
        return false;
      }
      if (error.ambiguous || error.kind === 'rate_limited') {
        if (attempts >= MAX_REPLY_ATTEMPTS) {
          await store.transitionInbound(binding.id, message.chertMessageId, ['reply_pending'],
            { state: 'reply_unknown', outcome: error.code ?? error.kind, attempts });
          return true;
        }
        await store.transitionInbound(binding.id, message.chertMessageId, ['reply_pending'],
          { attempts, notBefore: new Date(this.now() + Math.max(backoff(attempts, 2_000, 60_000), error.retryAfterMs ?? 0)) });
        return true;
      }
      await store.transitionInbound(binding.id, message.chertMessageId, ['reply_pending'],
        { state: 'failed', outcome: error.code ?? error.kind, replySealed: null, attempts });
      return true;
    }
  }

  /**
   * A short note from the connector, not from the Nomi. At most one per inbound text (same idempotency key), and at
   * most one of each kind per binding in NOTICE_QUIET_MS: the person heard about that trouble already, and the journal
   * row records each later case. A notice Chert certainly did not take gives its claim back.
   */
  private async notice(binding: Binding, messageId: string, kind: NoticeKind, sentence: string): Promise<void> {
    const { store, secrets, control, log } = this.deps;
    const apiKey = await secrets.get(binding.id, 'chert_api_key');
    const phone = await secrets.get(binding.id, 'owner_phone');
    if (!apiKey || !phone || !binding.chertProjectId || !binding.chertLineId) return;
    const at = new Date(this.now());
    if (!(await store.claimNotice(binding.id, kind, at, new Date(at.getTime() - NOTICE_QUIET_MS)))) {
      log.info('notice_held', { binding_id: binding.id, message_id: messageId, kind });
      return;
    }
    try {
      await control.sendSharedMessage(apiKey, binding.chertProjectId,
        { lineId: binding.chertLineId, recipient: phone, text: `Chert: ${sentence}` }, `nomi-notice-${binding.id}-${messageId}`);
      this.touch();
    } catch (error) {
      log.warn('notice_failed', { binding_id: binding.id, message_id: messageId, kind, error_kind: error instanceof ChertError ? error.kind : 'error' });
      if (!(error instanceof ChertError && error.ambiguous)) await store.releaseNotice(binding.id, kind, at);
    }
  }

  private async needsAttention(binding: Binding, reason: NonNullable<Binding['reason']>, messageId?: string): Promise<void> {
    const current = await this.deps.store.getBinding(binding.id);
    if (!current || current.state !== 'ready') return;
    await this.deps.store.updateBinding(binding.id, { state: 'needs_attention', reason });
    this.deps.log.warn('binding_needs_attention', { binding_id: binding.id, reason });
    this.deps.bindingChanged(binding.id);
    if (messageId && (reason === 'nomi_key_invalid' || reason === 'nomi_missing')) {
      await this.notice(binding, messageId, reason === 'nomi_key_invalid' ? 'key_invalid' : 'nomi_missing', reason === 'nomi_key_invalid'
        ? `Nomi refused the connection key. Reconnect Nomi at ${this.deps.publicOrigin} and your waiting texts will go through.`
        : `The chosen Nomi is no longer in your Nomi account. Choose one again at ${this.deps.publicOrigin}.`);
    }
  }

  private async onChertFailure(error: unknown, during: string): Promise<void> {
    if (error instanceof ChertError && error.kind === 'unauthorized' && this.binding.state === 'ready') {
      await this.needsAttention(this.binding, 'chert_key_invalid');
      return;
    }
    this.readFailures += 1;
    const window = Math.min(READ_BACKOFF_CAP_MS, this.normalMs * 2 ** this.readFailures);
    this.retryDelayMs = Math.max(Math.round(window * (0.5 + 0.5 * this.random())), error instanceof ChertError ? error.retryAfterMs ?? 0 : 0);
    this.deps.log.warn('chert_read_failed', {
      binding_id: this.binding.id, during, kind: error instanceof ChertError ? error.kind : 'error', code: error instanceof ChertError ? error.code : undefined,
      failures: this.readFailures, retry_in_ms: this.retryDelayMs,
    });
  }
}

/**
 * Start-up recovery across all bindings: a text left in `nomi_pending` may be in the companion's chat already, so it
 * becomes `nomi_uncertain` and is never sent again. Replies left in `reply_pending` are resent by the loop with the same key.
 */
export async function recoverInterrupted(store: Store, log: Logger): Promise<number> {
  const stuck = await store.listInboundInState('nomi_pending');
  for (const message of stuck) {
    await store.transitionInbound(message.bindingId, message.chertMessageId, ['nomi_pending'],
      { state: 'nomi_uncertain', outcome: 'interrupted', textSealed: null });
    log.warn('text_uncertain_after_restart', { binding_id: message.bindingId, message_id: message.chertMessageId });
  }
  return stuck.length;
}
