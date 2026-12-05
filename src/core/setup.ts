import { isVoiceChoice } from '../voice/voices.js';
import { randomInt, timingSafeEqual } from 'node:crypto';
import {
  ChertError, last4, normalizePhone, type Allowance, type ChertControl, type Line, type LoginPoll, type LoginStart, type Onboarding,
  type SharedMessage,
  type NomiGrant,
} from '../chert/control.js';
import { voiceAvailable, type Config } from '../config.js';
import type { Logger } from '../log.js';
import { NomiError, type Nomi, type NomiClient } from '../nomi/client.js';
import { fieldAad, SealError, type Sealer } from '../seal.js';
import type { AttentionReason, Binding, BindingPatch, BindingState, SecretName, SetupSession, Store } from '../store/types.js';
import type { Secrets } from './secrets.js';

/**
 * The setup and status flow, without HTTP. A person signs in with Chert (device login), gets a free trial line when the
 * project has no line it can use, adds a Chert project API key and a Nomi API key, chooses a Nomi, and pairs a phone by
 * texting a short code to the line. Then the binding is ready.
 *
 * Everything secret is sealed through `Secrets`; nothing here logs or returns a credential, a phone number or a text.
 * One process serves the connector, so concurrent steps of one session or one binding are serialized in memory.
 */

export const SETUP_IDLE_MS = 60 * 60_000;
/** A setup that Chert never approved is closed after this long untouched; anyone can start one without signing in. */
export const UNAPPROVED_SETUP_MS = 60 * 60_000;
/** Any other setup is closed after this long untouched. */
export const ABANDONED_SETUP_MS = 24 * 60 * 60_000;
export const STATUS_SESSION_MS = 30 * 24 * 60 * 60_000;
export const PAIRING_TTL_MS = 15 * 60_000;
/** No 0, O, 1, I or L: nothing a person can misread when typing it on a phone. */
export const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_LENGTH = 6;
/** How often the setup page may ask Chert whether the phone of a trial line request was verified. */
export const TRIAL_POLL_MS = 2_000;
export const CONNECTOR_NAME = 'nomi-connector';
export const DEVICE_NAME = 'Nomi connector';

const USABLE_LINE = new Set(['available', 'busy']);
/** Onboarding states in which the phone is verified and the line is the project's. */
const TRIAL_VERIFIED = new Set<Onboarding['status']>(['ready', 'demo_running', 'complete']);
const MANAGER_ROLES = new Set(['owner', 'admin']);
/** Reasons that only stop calls. A binding with one of them still serves texts. */
const CALL_REASONS = new Set<AttentionReason>(['line_taken', 'line_unavailable', 'chert_login_expired']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHERT_API_KEY = /^ftk_[A-Za-z0-9_-]{16,200}$/;
const CACHE_LIMIT = 500;
const NOMI_LIST_TTL_MS = 60_000;
const AVATAR_TTL_MS = 10 * 60_000;
const ALLOWANCE_TTL_MS = 60_000;

/** A refusal the person can act on. `message` is a plain sentence that is safe to show; `code` is for logs. */
export class SetupError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 502 | 503 = 422) {
    super(message);
    this.name = 'SetupError';
  }
}

export const SAY = {
  sessionEnded: 'This setup timed out. Start again.',
  wrongStep: 'This step is not open yet. Reload the page to see where you are.',
  chertUnreachable: 'Chert could not be reached. Try again in a moment.',
  chertBusy: 'Chert has too many sign-ins waiting. Try again in a few minutes.',
  signInExpired: 'The sign-in code expired before it was approved. Start again to get a new code.',
  signInFailed: 'Chert could not finish the sign-in. Start again.',
  role: 'Only an owner or admin of a Chert project can link a Nomi. Sign in again with an owner or admin account.',
  trialEnded: 'That trial line request ended before your phone was verified. Choose Get a trial line to start again.',
  trialLineOffline: 'Your phone is verified, but your trial line is not online yet. This page moves on by itself once it is.',
  chertKeyFormat: 'That is not a Chert project API key. Copy the whole key from the Developer page in Chert.',
  nomiKeyFormat: 'That does not look like a Nomi API key. In the Nomi app, open Profile, then Integrations, and copy the key.',
  nomiNone: 'This Nomi account has no Nomis yet. Create one in the Nomi app, then try again.',
  nomiNotInAccount: 'That Nomi is not in your Nomi account. Choose one from the list.',
  phoneInvalid: 'Enter the full number with its country code, starting with +.',
  phoneUnproven: 'Confirm your phone first: get a code on this page and text it from your paired phone.',
} as const;

/** What changed on a paired binding, for the text that tells its owner. */
type OwnerChange = 'nomi' | 'nomi_key' | 'chert_key' | 'disconnected';
/** How many live confirmation codes one binding keeps in memory: one per session that asked. */
const CONFIRM_CODES_PER_BINDING = 8;

/** Why Chert gave no trial line, as sentences the person can act on alone. */
export const TRIAL_SAY = {
  exhausted: 'This Chert account already used its free trial. Choose a plan for this project in Chert, then sign in here again.',
  dedicated: 'This Chert project has a dedicated line, so it cannot get a trial line. Sign in again and choose another project, or create a new one.',
  noCapacity: 'Every trial line is in use right now. Try again in a little while.',
  unconfigured: 'Free trial lines are not offered right now. Choose a plan in Chert, or try again later.',
  poolUnavailable: 'Trial lines are not available right now. Try again in a few minutes.',
  allocationBusy: 'Your trial line is not ready yet. Try again in a moment.',
  confirmEmail: 'Confirm the email address of your Chert account first, then choose Get a trial line again.',
  role: 'Only an owner or admin of this Chert project can get a trial line. Sign in again with an owner or admin account.',
  signIn: 'Your Chert sign-in no longer works. Sign in with Chert again.',
  failed: 'Chert could not give this project a trial line right now. Try again in a moment.',
} as const;

const TRIAL_REFUSALS = new Map<string, string>([
  ['shared_trial_exhausted', TRIAL_SAY.exhausted],
  ['trial_exhausted', TRIAL_SAY.exhausted],
  ['shared_project_has_dedicated_line', TRIAL_SAY.dedicated],
  ['shared_no_capacity', TRIAL_SAY.noCapacity],
  ['shared_trial_unconfigured', TRIAL_SAY.unconfigured],
  ['shared_pool_unavailable', TRIAL_SAY.poolUnavailable],
  ['shared_allocation_unavailable', TRIAL_SAY.allocationBusy],
  ['shared_trial_auth_required', TRIAL_SAY.confirmEmail],
  ['onboarding_forbidden', TRIAL_SAY.role],
  ['shared_forbidden', TRIAL_SAY.role],
  ['shared_allocation_forbidden', TRIAL_SAY.role],
]);
/** Refusals that clear up by themselves: the person only waits and tries again. */
const TRIAL_TRANSIENT = new Set(['shared_no_capacity', 'shared_pool_unavailable', 'shared_allocation_unavailable']);

export function trialSentence(error: unknown): string {
  if (!(error instanceof ChertError)) return TRIAL_SAY.failed;
  const known = error.code ? TRIAL_REFUSALS.get(error.code) : undefined;
  if (known) return known;
  switch (error.kind) {
    case 'unauthorized': return TRIAL_SAY.signIn;
    case 'rate_limited': return 'Chert is getting too many requests right now. Wait a minute, then try again.';
    case 'network': case 'server': return SAY.chertUnreachable;
    default: return TRIAL_SAY.failed;
  }
}

function trialStatus(error: unknown): 409 | 422 | 503 {
  if (!(error instanceof ChertError)) return 503;
  if (error.code && TRIAL_TRANSIENT.has(error.code)) return 503;
  if (error.code && TRIAL_REFUSALS.has(error.code)) return 409;
  return error.kind === 'network' || error.kind === 'server' || error.kind === 'rate_limited' ? 503 : 422;
}

export function nomiErrorSentence(error: unknown): string {
  if (!(error instanceof NomiError)) return 'Nomi could not be reached. Try again in a moment.';
  switch (error.kind) {
    case 'unauthorized': return 'Nomi did not accept this key. In the Nomi app, open Profile, then Integrations, and copy the key again.';
    case 'not_found': return 'Nomi could not find that Nomi in your account.';
    case 'rate_limited': return 'Nomi is getting too many requests right now. Wait a minute, then try again.';
    case 'quota_exhausted': return 'Your Nomi account reached its limit for today. Try again tomorrow.';
    case 'busy': return 'Your Nomi is busy right now. Try again in a moment.';
    default: return 'Nomi could not check this key right now. Try again in a moment.';
  }
}

export function chertKeySentence(error: unknown): string {
  if (error instanceof ChertError) {
    switch (error.kind) {
      case 'unauthorized': return 'Chert did not accept this key. Copy it again, or create a new key in the same project you signed in with.';
      case 'forbidden': return 'This key cannot read texts. Create a key with read and write access.';
      case 'not_found': case 'conflict': case 'invalid':
        return 'Chert could not read texts for this project with this key. Check that the project is on the Shared plan or a free trial.';
      case 'rate_limited': return 'Chert is getting too many requests right now. Wait a minute, then try again.';
      default: break;
    }
  }
  return SAY.chertUnreachable;
}

export type SetupStep =
  | 'start' | 'signin' | 'trial_line' | 'trial_verify' | 'chert_key' | 'nomi_key' | 'choose' | 'phone' | 'pair' | 'status' | 'disconnected';
/** Calls on this binding: on, held by another session of the line, not available right now, or not offered here. */
export type CallsState = 'on' | 'held_elsewhere' | 'unavailable' | 'off';

export interface Limits {
  plan: string | null;
  trial: boolean;
  minutesLeft: number | null;
  dailyMinutes: number | null;
  trialMinutesLeft: number | null;
  trialEndsAt: Date | null;
}

/** What the pages need. No credential, no phone number beyond its last four digits. */
export interface SetupView {
  simpleSignup?:boolean;
  managedAuthorization?:boolean;
  step: SetupStep;
  /** A sentence to show once, for example why a sign-in was refused. */
  notice: string | null;
  voice: boolean;
  voiceChoice: string | null;
  signIn: { userCode: string; url: string; expiresAt: Date; intervalMs: number } | null;
  /** A trial line request waiting for the phone verification on Chert's own page. */
  trial: { verificationUrl: string; expiresAt: Date | null } | null;
  lineNumber: string | null;
  ownerLast4: string | null;
  nomi: { id: string; name: string } | null;
  pairing: { active: boolean; expiresAt: Date | null };
  state: BindingState | null;
  reason: AttentionReason | null;
  calls: CallsState;
  loginExpiresAt: Date | null;
  limits: Limits | null;
  /**
   * True on the status of a paired binding reached by signing in again, until this session proves the paired phone
   * with a code texted from it. `pairing` then describes that code. A limited session sees the status and may
   * disconnect, sign in again or check calls, but changes no key, Nomi or phone.
   */
  limited: boolean;
}

export type SignInPoll =
  | { status: 'idle' }
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'refused'; message: string }
  /** `session` may be a different session than the one polled (signing in again reaches an existing binding). */
  | { status: 'approved'; session: SetupSession };

export interface PairingCode {
  /** The code the person texts. Returned once, to the page that asked; only its digest is stored. */
  code: string;
  expiresAt: Date;
  lineNumber: string | null;
  ownerLast4: string | null;
}

export interface PairingMessage { id: string; text: string | null; maskedRecipient: string | null; createdAt: Date }

export interface OperatorSummary {
  states: Record<BindingState, number>;
  reasons: Partial<Record<AttentionReason, number>>;
  bindings: Array<{ id: string; state: BindingState; reason: AttentionReason | null }>;
}

export interface SetupHooks {
  /** A binding changed state (ready, disconnected, fixed): the supervisor starts or stops its work. */
  bindingChanged(id: string): void | Promise<void>;
}

export interface SetupDeps {
  store: Store;
  secrets: Secrets;
  sealer: Sealer;
  control: ChertControl;
  nomi: (apiKey: string) => NomiClient;
  config: Config;
  log: Logger;
  hooks: SetupHooks;
  clock?: () => Date;
}

/** A device login waiting for approval, sealed into the setup session. */
interface PendingLogin { d: string; u: string; v: string; e: number; i: number; n?:boolean }

/**
 * A trial line request, sealed into the setup session so a reload resumes it. `n` counts requests (an ended one is
 * followed by a new one), `k` is the idempotency key of the current request, and `i`, `s`, `u` and `e` are Chert's
 * onboarding id, its last status, its verification page and when it ends, once Chert answered.
 */
interface PendingTrial { n: number; k: string; i: string | null; s: Onboarding['status'] | null; u: string | null; e: number | null }

class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return result;
  }
}

/** A small map that forgets its oldest entries past a size, for caches and notices. */
class Bounded<V> extends Map<string, V> {
  constructor(private readonly limit: number) { super(); }
  override set(key: string, value: V): this {
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > this.limit) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
    return this;
  }
}

/** Candidate codes in a text: each 6-character word, and the whole text when it is 6 characters without spaces. */
export function pairingCandidates(text: string): string[] {
  const upper = text.normalize('NFKC').toUpperCase().slice(0, 1000);
  const found = new Set(upper.split(/[^A-Z0-9]+/).filter(word => word.length === PAIRING_LENGTH));
  const compact = upper.replace(/[^A-Z0-9]/g, '');
  if (compact.length === PAIRING_LENGTH) found.add(compact);
  return [...found].slice(0, 20);
}

export class SetupService {
  private readonly locks = new KeyedLock();
  private readonly notices = new Bounded<string>(CACHE_LIMIT);
  private readonly lastPoll = new Bounded<number>(CACHE_LIMIT);
  private readonly lastTrialPoll = new Bounded<number>(CACHE_LIMIT);
  private readonly lastConfirmPoll = new Bounded<number>(CACHE_LIMIT);
  /**
   * Live confirmation codes by binding, as digests, so the message loop can turn a text down without a database read.
   * The store stays the authority; a restart forgets them until the waiting page asks again (see `view`).
   */
  private readonly armed = new Bounded<Map<string, { sessionId: string; expiresAt: number }>>(CACHE_LIMIT);
  /** Texts that proved a phone, so the loop seeing them again still keeps them from Nomi. */
  private readonly confirmedTexts = new Bounded<true>(CACHE_LIMIT);
  private noticeSeq = 0;
  private readonly nomiCache = new Bounded<{ at: number; nomis: Nomi[] }>(CACHE_LIMIT);
  private readonly avatarCache = new Bounded<{ at: number; avatar: { contentType: string; bytes: Buffer } | undefined }>(CACHE_LIMIT);
  private readonly allowanceCache = new Bounded<{ at: number; allowance: Allowance | undefined }>(CACHE_LIMIT);

  constructor(private readonly deps: SetupDeps) {}

  private now(): number {
    return this.deps.clock ? this.deps.clock().getTime() : Date.now();
  }

  private get voice(): boolean {
    return voiceAvailable(this.deps.config);
  }

  // Sessions.

  /** The live session with this id, or undefined. A setup session idles out after an hour; each use extends it. */
  async openSession(id: string): Promise<SetupSession | undefined> {
    if (!UUID.test(id)) return undefined;
    let session = await this.deps.store.getSetupSession(id);
    if (!session) return undefined;
    const now = this.now();
    if (session.expiresAt.getTime() <= now) {
      await this.deps.store.deleteSetupSession(id);
      this.forget(id);
      return undefined;
    }
    const binding = await this.deps.store.getBinding(session.bindingId);
    if (!binding) return undefined;
    if (binding.state === 'setup' && session.expiresAt.getTime() - now < SETUP_IDLE_MS - 60_000) {
      session = await this.deps.store.updateSetupSession(id, { expiresAt: new Date(now + SETUP_IDLE_MS) });
    }
    return session;
  }

  /** The token every POST of this session carries. Derived from the session id, so nothing more is stored. */
  csrfToken(session: SetupSession): string {
    return this.deps.sealer.digest(session.id, 'csrf');
  }

  checkCsrf(session: SetupSession, token: string | undefined): boolean {
    if (!token) return false;
    const expected = Buffer.from(this.csrfToken(session));
    const given = Buffer.from(token);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  private forget(sessionId: string): void {
    this.notices.delete(sessionId);
    this.lastPoll.delete(sessionId);
    this.lastTrialPoll.delete(sessionId);
    this.lastConfirmPoll.delete(sessionId);
  }

  /**
   * A session of a paired binding that has not proved the paired phone may not change it. A sign-in alone does not
   * prove it: an owner can be talked into approving a sign-in started by someone else.
   */
  private requireProof(session: SetupSession, binding: Binding): void {
    if (binding.state === 'setup' || session.phoneVerifiedAt) return;
    throw new SetupError('phone_unproven', SAY.phoneUnproven, 403);
  }

  // Step 1: sign in with Chert.

  /**
   * Starts Chert's browser sign-in. Without a session, or when the session's binding was disconnected, a new binding
   * and session are made. Returns the session to set in the cookie.
   */
  async startSignIn(current: SetupSession | undefined): Promise<SetupSession> {
    let login: LoginStart;
    try {
      login = await this.deps.control.startLogin(DEVICE_NAME,Boolean(this.deps.config.simpleSignup));
    } catch (error) {
      this.deps.log.warn('setup_signin_start_failed', { kind: error instanceof ChertError ? error.kind : 'error' });
      throw new SetupError('signin_unavailable', error instanceof ChertError && error.kind === 'rate_limited' ? SAY.chertBusy : SAY.chertUnreachable, 503);
    }
    let session = current;
    const binding = session ? await this.deps.store.getBinding(session.bindingId) : undefined;
    if (!session || !binding || binding.state === 'disconnected') {
      const fresh = await this.deps.store.createBinding();
      if (session) await this.retire(session);
      session = await this.deps.store.createSetupSession(fresh.id, new Date(this.now() + SETUP_IDLE_MS));
    }
    const pending: PendingLogin = {
      d: login.deviceCode, u: login.userCode, v: login.verificationUrlComplete, e: this.now() + login.expiresIn * 1000, i: login.interval,
      n:Boolean(this.deps.config.simpleSignup),
    };
    session = await this.deps.store.updateSetupSession(session.id, {
      deviceCodeSealed: this.deps.sealer.seal(JSON.stringify(pending), this.loginAad(session)),
    });
    this.forget(session.id);
    this.deps.log.info('setup_signin_started', { session_id: session.id, binding_id: session.bindingId });
    return session;
  }

  /**
   * Asks Chert once whether the sign-in was approved, at most once per Chert's interval. On approval the credential is
   * checked (owner or admin) and stored sealed, or thrown away with a sentence for the person. A project without a line
   * it can use goes on to the trial line step.
   */
  async pollSignIn(current: SetupSession): Promise<SignInPoll> {
    return this.locks.run(`session:${current.id}`, async () => {
      const session = await this.deps.store.getSetupSession(current.id);
      if (!session?.deviceCodeSealed) return { status: 'idle' };
      const pending = this.openPending(session);
      const now = this.now();
      if (!pending || now >= pending.e) {
        await this.clearPending(session);
        this.notices.set(session.id, SAY.signInExpired);
        return { status: 'expired' };
      }
      const last = this.lastPoll.get(session.id);
      if (last !== undefined && now - last < pending.i * 1000) return { status: 'pending' };
      this.lastPoll.set(session.id, now);
      let result: LoginPoll;
      try {
        result = await this.deps.control.pollLogin(pending.d,pending.n===true);
      } catch (error) {
        await this.clearPending(session);
        this.deps.log.warn('setup_signin_poll_failed', { session_id: session.id, kind: error instanceof ChertError ? error.kind : 'error' });
        return this.refuse(session, SAY.signInFailed);
      }
      if (result.status === 'pending') return { status: 'pending' };
      // From here the device code is spent: Chert hands the credential over once.
      await this.clearPending(session);
      if (result.status === 'expired') {
        this.notices.set(session.id, SAY.signInExpired);
        return { status: 'expired' };
      }
      const approved = result.grant?await this.approveGrant(session,result.grant):await this.approve(session, result.accessToken, result.projectId, result.expiresIn);
      // The session read above still shows the spent device code: hand back the stored one.
      if (approved.status !== 'approved') return approved;
      return { status: 'approved', session: (await this.deps.store.getSetupSession(approved.session.id)) ?? approved.session };
    });
  }

  /** The dedicated Chert grant includes server-verified phone proof, never a browser assertion. */
  private async approveGrant(session:SetupSession,g:NomiGrant):Promise<SignInPoll> {
    return this.locks.run(`project:${g.projectId}`,async()=>{
    const {store,control,secrets,hooks}=this.deps;
    if(!MANAGER_ROLES.has((await control.whoami(g.access,g.projectId)).role))return this.refuse(session,SAY.role);
    const line=(await control.lines(g.access,g.projectId)).find(l=>l.id===g.lineId);
    if(!line)return this.refuse(session,SAY.chertUnreachable);
    const existing=(await store.listBindings(['ready','needs_attention'])).find(b=>b.chertProjectId===g.projectId);
    if(existing&&(existing.chertLineId!==g.lineId||await secrets.get(existing.id,'owner_phone')!==g.phone)) {
      await control.revokeGrant(g.refresh);
      return this.refuse(session,'Use the phone already paired with this Nomi connection.');
    }
    let target=session;
    if(existing&&existing.id!==session.bindingId) {
      target=await store.createSetupSession(existing.id,new Date(this.now()+STATUS_SESSION_MS));
      await this.retire(session);
    }
    for(const other of await store.listBindings(['setup'])) {
      if(other.id!==target.bindingId&&other.chertProjectId===g.projectId)await this.abandon(other.id);
    }
    await this.locks.run(`binding:${target.bindingId}`,async()=>{
      const b=await store.getBinding(target.bindingId);
      if(!b||b.state==='disconnected')throw new SetupError('session_ended',SAY.sessionEnded,401);
      if(existing?.connectorBindingId) {
        const connection=await secrets.get(existing.id,'connector_connection');
        if(!connection)throw new SetupError('connection_missing','Reconnect calls before changing this authorization.',409);
        await control.adoptGrant(g.access,existing.connectorBindingId,connection);
      }
      const previous=await secrets.get(target.bindingId,'chert_grant');
      await secrets.set(target.bindingId,'chert_grant',JSON.stringify(g));
      await secrets.set(target.bindingId,'owner_phone',g.phone);
      await store.updateBinding(target.bindingId,{chertProjectId:g.projectId,chertLineId:g.lineId,lineNumber:line.phone_number??line.display_name??null,ownerLast4:last4(g.phone),chertLoginExpiresAt:null});
      if(existing&&['chert_key_invalid','chert_login_expired'].includes(existing.reason??'')) {
        const calls=this.voice?await this.holdLine((await store.getBinding(target.bindingId))!,new Set()):{patch:{},reason:null};
        await store.updateBinding(target.bindingId,{...calls.patch,state:'ready',reason:calls.reason});
      }
      await store.updateSetupSession(target.id,{phoneVerifiedAt:new Date(this.now()),expiresAt:new Date(this.now()+(existing?STATUS_SESSION_MS:SETUP_IDLE_MS))});
      if(previous)await control.revokeGrant((JSON.parse(previous) as NomiGrant).refresh).catch(()=>{this.deps.log.warn('setup_previous_grant_revoke_failed',{binding_id:target.bindingId});});
      hooks.bindingChanged(target.bindingId);
    });
    return {status:'approved',session:(await store.getSetupSession(target.id))!};
    });
  }

  private async approve(session: SetupSession, login: string, projectId: string, expiresIn: number): Promise<SignInPoll> {
    const { control, store, log } = this.deps;
    let role: string;
    try {
      role = (await control.whoami(login, projectId)).role;
    } catch (error) {
      log.warn('setup_whoami_failed', { session_id: session.id, kind: error instanceof ChertError ? error.kind : 'error' });
      return this.refuse(session, SAY.signInFailed);
    }
    if (!MANAGER_ROLES.has(role)) {
      log.warn('setup_signin_refused', { session_id: session.id, project_id: projectId, reason: 'role' });
      return this.refuse(session, SAY.role);
    }
    const loginExpiresAt = new Date(this.now() + expiresIn * 1000);
    const current = await store.getBinding(session.bindingId);

    // Signing in again reaches the binding this project already has: its status page, with the credential renewed.
    const existing = (await store.listBindings(['ready', 'needs_attention']))
      .filter(b => b.chertProjectId === projectId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
    if (existing) {
      let target: SetupSession;
      if (existing.id === session.bindingId) {
        target = await store.updateSetupSession(session.id, { expiresAt: new Date(this.now() + STATUS_SESSION_MS) });
      } else {
        target = await store.createSetupSession(existing.id, new Date(this.now() + STATUS_SESSION_MS));
        await this.retire(session);
      }
      await this.locks.run(`binding:${existing.id}`, async () => {
        await this.deps.secrets.set(existing.id, 'chert_login', login);
        let binding = await store.updateBinding(existing.id, { chertLoginExpiresAt: loginExpiresAt });
        if (binding.reason === 'chert_login_expired') {
          binding = await store.updateBinding(existing.id, { state: binding.state === 'needs_attention' ? 'ready' : binding.state, reason: null });
        }
        if (this.voice && binding.state === 'ready' && !binding.connectorBindingId && binding.reason !== 'line_taken') {
          const calls = await this.holdLine(binding, new Set());
          await store.updateBinding(existing.id, { ...calls.patch, reason: calls.reason });
        }
        this.deps.hooks.bindingChanged(existing.id);
      });
      log.info('setup_signin_approved', { session_id: target.id, binding_id: existing.id, project_id: projectId, existing: true });
      return { status: 'approved', session: target };
    }

    // A new setup needs a Shared or trial line it can use. Without a Shared allocation, or without a usable line, the
    // next step asks Chert for a free trial line instead.
    let allowance: Allowance | undefined;
    try {
      allowance = await control.allowance(login, projectId);
    } catch {
      allowance = undefined;
    }
    let line: Line | undefined;
    if (allowance?.shared !== false) {
      let lines: Line[];
      try {
        lines = await control.lines(login, projectId);
      } catch (error) {
        log.warn('setup_lines_failed', { session_id: session.id, kind: error instanceof ChertError ? error.kind : 'error' });
        return this.refuse(session, SAY.chertUnreachable);
      }
      line = lines.find(l => USABLE_LINE.has(l.status));
    }

    let target = session;
    let bindingId = session.bindingId;
    if (!current || current.state !== 'setup' || (current.chertProjectId !== null && current.chertProjectId !== projectId)) {
      const fresh = await store.createBinding();
      target = await store.createSetupSession(fresh.id, new Date(this.now() + SETUP_IDLE_MS));
      bindingId = fresh.id;
      await this.retire(session);
    }
    // One setup per project: an older setup of the same project left in another browser stops here.
    for (const other of await store.listBindings(['setup'])) {
      if (other.id !== bindingId && other.chertProjectId === projectId) await this.abandon(other.id);
    }
    // A trial line request still waiting on this session finishes first: the line serves the phone only once verified.
    if (line && target.id === session.id && this.trialWaiting(session)) line = undefined;
    await this.deps.secrets.set(bindingId, 'chert_login', login);
    await store.updateBinding(bindingId, {
      chertProjectId: projectId, chertLineId: line?.id ?? null, lineNumber: line ? line.phone_number ?? line.display_name ?? null : null,
      chertLoginExpiresAt: loginExpiresAt,
    });
    this.allowanceCache.set(bindingId, { at: this.now(), allowance });
    log.info('setup_signin_approved', {
      session_id: target.id, binding_id: bindingId, project_id: projectId, line_id: line?.id ?? null, existing: false, trial: !line,
    });
    return { status: 'approved', session: target };
  }

  private refuse(session: SetupSession, message: string): SignInPoll {
    this.notices.set(session.id, message);
    return { status: 'refused', message };
  }

  private loginAad(session: SetupSession): string {
    return fieldAad(session.bindingId, `device_login:${session.id}`);
  }

  private openPending(session: SetupSession): PendingLogin | undefined {
    if (!session.deviceCodeSealed) return undefined;
    try {
      const value = JSON.parse(this.deps.sealer.open(session.deviceCodeSealed, this.loginAad(session))) as PendingLogin;
      return typeof value.d === 'string' && typeof value.e === 'number' && typeof value.i === 'number' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async clearPending(session: SetupSession): Promise<void> {
    await this.deps.store.updateSetupSession(session.id, { deviceCodeSealed: null });
    this.lastPoll.delete(session.id);
  }

  /** Ends a session the browser no longer uses. A setup it carried is abandoned. */
  private async retire(session: SetupSession): Promise<void> {
    await this.deps.store.deleteSetupSession(session.id);
    this.forget(session.id);
    const binding = await this.deps.store.getBinding(session.bindingId);
    if (binding?.state === 'setup') await this.abandon(binding.id);
  }

  /** A setup nobody will finish: no more work, no secrets kept. */
  private async abandon(bindingId: string): Promise<void> {
    await this.locks.run(`binding:${bindingId}`, async () => {
      const binding = await this.deps.store.getBinding(bindingId);
      if (!binding || binding.state !== 'setup') return;
      await this.deps.store.updateBinding(bindingId, { state: 'disconnected', reason: null });
      const grant=await this.deps.secrets.get(bindingId,'chert_grant');
      if(grant)await this.deps.control.revokeGrant((JSON.parse(grant) as NomiGrant).refresh);
      await this.deps.store.clearSecrets(bindingId);
      this.deps.hooks.bindingChanged(bindingId);
      this.deps.log.info('setup_abandoned', { binding_id: bindingId });
    });
  }

  /**
   * Abandons setups untouched for a while (lost browsers): one Chert never approved (no project) after
   * `unapprovedMs`, any other after `maxAgeMs`. Returns how many. Safe to call on a timer.
   */
  async sweepAbandoned(maxAgeMs = ABANDONED_SETUP_MS, unapprovedMs = UNAPPROVED_SETUP_MS): Promise<number> {
    const stale = (await this.deps.store.listBindings(['setup']))
      .filter(b => this.now() - b.updatedAt.getTime() >= (b.chertProjectId ? maxAgeMs : unapprovedMs));
    for (const binding of stale) await this.abandon(binding.id).catch(()=>this.deps.log.warn('setup_abandon_retry',{binding_id:binding.id}));
    // A failed revocation keeps its sealed grant until the next sweep, including across restarts.
    for(const binding of await this.deps.store.listBindings(['disconnected'])) {
      if(await this.has(binding.id,'chert_grant'))await this.disconnect(binding.id).catch(()=>this.deps.log.warn('setup_disconnect_retry',{binding_id:binding.id}));
    }
    return stale.length;
  }

  // Step 1b: a free trial line for a project without a line it can use.

  /**
   * Asks Chert for a Shared trial line and starts the phone verification for it. The idempotency key is kept on the
   * session before the request leaves, so every retry (a second click, a lost answer, a refusal) reaches the same Chert
   * session. Only a request that ended (expired or cancelled) is followed by a new key.
   */
  async startTrial(current: SetupSession): Promise<void> {
    await this.locks.run(`binding:${current.bindingId}`, async () => {
      const { control, log } = this.deps;
      const session = await this.deps.store.getSetupSession(current.id);
      if (!session) throw new SetupError('session_ended', SAY.sessionEnded, 401);
      const binding = await this.bindingFor(session, ['setup']);
      const login = await this.secret(binding.id, 'chert_login');
      if (!binding.chertProjectId || binding.chertLineId || !login) throw new SetupError('wrong_step', SAY.wrongStep, 409);
      let trial = this.openTrial(session);
      if (!trial || this.trialEnded(trial)) {
        const n = (trial?.n ?? 0) + 1;
        trial = { n, k: this.trialKey(session, n), i: null, s: null, u: null, e: null };
        await this.saveTrial(session, trial);
      }
      this.notices.delete(session.id);
      let onboarding: Onboarding;
      try {
        onboarding = await control.startOnboarding(login, binding.chertProjectId, trial.k);
      } catch (error) {
        log.warn('setup_trial_refused', {
          session_id: session.id, binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error',
          code: error instanceof ChertError ? error.code ?? null : null,
        });
        throw new SetupError('trial_refused', trialSentence(error), trialStatus(error));
      }
      log.info('setup_trial_started', { session_id: session.id, binding_id: binding.id, onboarding_id: onboarding.id, status: onboarding.status });
      if ((await this.applyTrial(session, binding, login, trial, onboarding)) === 'ended') {
        throw new SetupError('trial_ended', SAY.trialEnded, 409);
      }
    });
  }

  /**
   * Asks Chert whether the phone of the waiting trial line request was verified, at most every `TRIAL_POLL_MS`. Once it
   * was, the project's line is stored and setup moves on to the Chert API key. A request that ended goes back to the
   * trial line offer, with a sentence.
   */
  async pollTrial(current: SetupSession): Promise<void> {
    if (!current.onboardingSealed) return;
    await this.locks.run(`binding:${current.bindingId}`, async () => {
      const { control, log, store } = this.deps;
      const session = await store.getSetupSession(current.id);
      const trial = session ? this.openTrial(session) : undefined;
      if (!session || !trial?.i || trial.s === 'expired' || trial.s === 'cancelled') return;
      const binding = await store.getBinding(session.bindingId);
      if (!binding || binding.state !== 'setup' || !binding.chertProjectId || binding.chertLineId) return;
      const now = this.now();
      const last = this.lastTrialPoll.get(session.id);
      if (last !== undefined && now - last < TRIAL_POLL_MS) return;
      this.lastTrialPoll.set(session.id, now);
      const login = await this.secret(binding.id, 'chert_login');
      if (!login) return;
      let onboarding: Onboarding;
      try {
        onboarding = await control.getOnboarding(login, binding.chertProjectId, trial.i);
      } catch (error) {
        log.warn('setup_trial_poll_failed', {
          session_id: session.id, binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error',
          code: error instanceof ChertError ? error.code ?? null : null,
        });
        // Chert no longer serves this request to this sign-in (gone, ended, or another account): offer a new one.
        if (error instanceof ChertError && (error.kind === 'not_found' || error.kind === 'forbidden' || error.status === 410)) {
          await this.endTrial(session, binding, trial, 'expired');
        }
        return;
      }
      if (onboarding.id !== trial.i) return;
      await this.applyTrial(session, binding, login, trial, onboarding);
    });
  }

  /** Records what Chert said about a trial line request. Once the phone is verified, the project's line is stored. */
  private async applyTrial(session: SetupSession, binding: Binding, login: string, trial: PendingTrial, onboarding: Onboarding): Promise<'waiting' | 'ended' | 'line'> {
    const { control, store, log } = this.deps;
    const ends = Date.parse(onboarding.expiresAt);
    const next: PendingTrial = { ...trial, i: onboarding.id, s: onboarding.status, u: onboarding.verificationUrl, e: Number.isNaN(ends) ? null : ends };
    if (onboarding.status === 'expired' || onboarding.status === 'cancelled') {
      await this.endTrial(session, binding, next, onboarding.status);
      return 'ended';
    }
    if (!TRIAL_VERIFIED.has(onboarding.status)) {
      await this.saveTrial(session, next);
      return 'waiting';
    }
    let lines: Line[] = [];
    try {
      lines = await control.lines(login, binding.chertProjectId!);
    } catch (error) {
      log.warn('setup_lines_failed', { session_id: session.id, kind: error instanceof ChertError ? error.kind : 'error' });
    }
    const usable = lines.filter(l => USABLE_LINE.has(l.status));
    const line = onboarding.lineId ? usable.find(l => l.id === onboarding.lineId) : usable[0];
    if (!line) {
      await this.saveTrial(session, next);
      this.notices.set(session.id, SAY.trialLineOffline);
      log.warn('setup_trial_line_unusable', { session_id: session.id, binding_id: binding.id, line_id: onboarding.lineId });
      return 'waiting';
    }
    await store.updateBinding(binding.id, { chertLineId: line.id, lineNumber: line.phone_number ?? onboarding.receivingNumber ?? line.display_name ?? null });
    await store.updateSetupSession(session.id, { onboardingSealed: null });
    this.notices.delete(session.id);
    this.lastTrialPoll.delete(session.id);
    // The allowance read at sign-in predates the trial.
    this.allowanceCache.delete(binding.id);
    log.info('setup_trial_line_ready', { session_id: session.id, binding_id: binding.id, line_id: line.id, onboarding_id: onboarding.id });
    return 'line';
  }

  private async endTrial(session: SetupSession, binding: Binding, trial: PendingTrial, status: 'expired' | 'cancelled'): Promise<void> {
    await this.saveTrial(session, { ...trial, s: status });
    this.notices.set(session.id, SAY.trialEnded);
    this.deps.log.info('setup_trial_ended', { session_id: session.id, binding_id: binding.id, onboarding_id: trial.i, status });
  }

  /** The idempotency key of a session's `n`th trial line request: the same for every retry of that request. */
  private trialKey(session: SetupSession, n: number): string {
    return `nomi-trial-${this.deps.sealer.digest(`${session.id}:${n}`, 'trial-line')}`;
  }

  private trialAad(session: SetupSession): string {
    return fieldAad(session.bindingId, `trial_line:${session.id}`);
  }

  private async saveTrial(session: SetupSession, trial: PendingTrial): Promise<void> {
    await this.deps.store.updateSetupSession(session.id, { onboardingSealed: this.deps.sealer.seal(JSON.stringify(trial), this.trialAad(session)) });
  }

  private openTrial(session: SetupSession): PendingTrial | undefined {
    if (!session.onboardingSealed) return undefined;
    try {
      const value = JSON.parse(this.deps.sealer.open(session.onboardingSealed, this.trialAad(session))) as PendingTrial;
      return typeof value.n === 'number' && typeof value.k === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /** Expired or cancelled on Chert, or past its end while still waiting for the phone. */
  private trialEnded(trial: PendingTrial): boolean {
    if (trial.s === 'expired' || trial.s === 'cancelled') return true;
    return trial.s === 'awaiting_verification' && trial.e !== null && trial.e <= this.now();
  }

  /** True while a trial line request of this session waits on Chert. */
  private trialWaiting(session: SetupSession): boolean {
    const trial = this.openTrial(session);
    return Boolean(trial?.i) && !this.trialEnded(trial!);
  }

  // Steps 2 to 5.

  /**
   * Step 2, or a fix later: the project API key that reads and sends texts. A session that has not proved the phone may
   * replace only a key Chert stopped accepting: without a working key no text can prove the phone, and a new key must
   * read this same project, so it moves nothing to anyone else. The owner is told either way.
   */
  async setChertApiKey(session: SetupSession, raw: string): Promise<void> {
    if(await this.has(session.bindingId,'chert_grant'))throw new SetupError('wrong_step','Reconnect with Chert to renew this connection.',409);
    const key = raw.trim();
    if (!CHERT_API_KEY.test(key)) throw new SetupError('chert_key_format', SAY.chertKeyFormat);
    await this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['setup', 'ready', 'needs_attention']);
      if (!(binding.state === 'needs_attention' && binding.reason === 'chert_key_invalid')) this.requireProof(session, binding);
      if (!binding.chertProjectId || (binding.state === 'setup' && (!binding.chertLineId || !(await this.has(binding.id, 'chert_login'))))) {
        throw new SetupError('wrong_step', SAY.wrongStep, 409);
      }
      try {
        await this.deps.control.listSharedMessages(key, binding.chertProjectId);
      } catch (error) {
        this.deps.log.warn('setup_chert_key_refused', { binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error' });
        throw new SetupError('chert_key_refused', chertKeySentence(error));
      }
      const previous = binding.state === 'setup' ? undefined : await this.secret(binding.id, 'chert_api_key');
      await this.deps.secrets.set(binding.id, 'chert_api_key', key);
      if (binding.state === 'needs_attention' && binding.reason === 'chert_key_invalid') await this.backToReady(binding);
      this.deps.log.info('setup_chert_key_saved', { binding_id: binding.id });
      if (binding.state !== 'setup' && previous !== key) await this.notifyOwner(binding, 'chert_key', previous);
    });
  }

  /** Step 3, or a fix later: the person's Nomi API key, checked by listing their Nomis. */
  async setNomiKey(session: SetupSession, raw: string): Promise<void> {
    const key = raw.trim();
    let client: NomiClient;
    try {
      client = this.deps.nomi(key);
    } catch {
      throw new SetupError('nomi_key_format', SAY.nomiKeyFormat);
    }
    await this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['setup', 'ready', 'needs_attention']);
      this.requireProof(session, binding);
      if (binding.state === 'setup' && !(await this.has(binding.id, 'chert_api_key'))) throw new SetupError('wrong_step', SAY.wrongStep, 409);
      let nomis: Nomi[];
      try {
        nomis = await client.listNomis();
      } catch (error) {
        this.deps.log.warn('setup_nomi_key_refused', { binding_id: binding.id, kind: error instanceof NomiError ? error.kind : 'error' });
        throw new SetupError('nomi_key_refused', nomiErrorSentence(error));
      }
      if (!nomis.length) throw new SetupError('nomi_none', SAY.nomiNone);
      const previous = binding.state === 'setup' ? undefined : await this.secret(binding.id, 'nomi_api_key');
      await this.deps.secrets.set(binding.id, 'nomi_api_key', key);
      this.nomiCache.set(binding.id, { at: this.now(), nomis });
      this.dropAvatars(binding.id);
      const chosen = binding.nomiId ? nomis.find(n => n.uuid === binding.nomiId) : undefined;
      if (binding.state === 'setup') {
        if (binding.nomiId && !chosen) await this.deps.store.updateBinding(binding.id, { nomiId: null, nomiName: null });
      } else if (chosen) {
        await this.deps.store.updateBinding(binding.id, { nomiName: chosen.name });
        if (binding.state === 'needs_attention' && (binding.reason === 'nomi_key_invalid' || binding.reason === 'nomi_missing')) await this.backToReady(binding);
      } else {
        // The new key is for an account without the chosen Nomi: the person chooses again before texts resume.
        await this.deps.store.updateBinding(binding.id, { state: 'needs_attention', reason: 'nomi_missing' });
        this.deps.hooks.bindingChanged(binding.id);
      }
      this.deps.log.info('setup_nomi_key_saved', { binding_id: binding.id, count: nomis.length });
      if (binding.state !== 'setup' && previous !== key) await this.notifyOwner(binding, 'nomi_key');
    });
  }

  /** The Nomis of the saved key, for the picker. Cached for a minute. Not for a session that has not proved the phone. */
  async nomis(session: SetupSession): Promise<Array<{ id: string; name: string }>> {
    const binding = await this.deps.store.getBinding(session.bindingId);
    if (binding) this.requireProof(session, binding);
    return (await this.nomiList(session.bindingId, false)).map(n => ({ id: n.uuid, name: n.name }));
  }

  private async nomiList(bindingId: string, fresh: boolean): Promise<Nomi[]> {
    const cached = this.nomiCache.get(bindingId);
    if (!fresh && cached && this.now() - cached.at < NOMI_LIST_TTL_MS) return cached.nomis;
    const key = await this.secret(bindingId, 'nomi_api_key');
    if (!key) throw new SetupError('wrong_step', SAY.wrongStep, 409);
    try {
      const nomis = await this.deps.nomi(key).listNomis();
      this.nomiCache.set(bindingId, { at: this.now(), nomis });
      return nomis;
    } catch (error) {
      throw new SetupError('nomi_list_failed', nomiErrorSentence(error), 502);
    }
  }

  /**
   * A Nomi's avatar through the saved key, only for a Nomi of this account. Cached for ten minutes. A session that has
   * not proved the phone of a paired binding sees only the chosen Nomi's.
   */
  async avatar(session: SetupSession, nomiId: string): Promise<{ contentType: string; bytes: Buffer } | undefined> {
    if (!UUID.test(nomiId)) return undefined;
    if (!session.phoneVerifiedAt) {
      const binding = await this.deps.store.getBinding(session.bindingId);
      if (binding && binding.state !== 'setup' && binding.nomiId?.toLowerCase() !== nomiId.toLowerCase()) return undefined;
    }
    const cacheKey = `${session.bindingId}:${nomiId.toLowerCase()}`;
    const cached = this.avatarCache.get(cacheKey);
    if (cached && this.now() - cached.at < AVATAR_TTL_MS) return cached.avatar;
    let nomis: Nomi[];
    try {
      nomis = await this.nomiList(session.bindingId, false);
    } catch {
      return undefined;
    }
    if (!nomis.some(n => n.uuid.toLowerCase() === nomiId.toLowerCase())) return undefined;
    const key = await this.secret(session.bindingId, 'nomi_api_key');
    if (!key) return undefined;
    let avatar: { contentType: string; bytes: Buffer } | undefined;
    try {
      avatar = await this.deps.nomi(key).avatar(nomiId);
    } catch {
      return undefined;
    }
    this.avatarCache.set(cacheKey, { at: this.now(), avatar });
    return avatar;
  }

  private dropAvatars(bindingId: string): void {
    for (const key of [...this.avatarCache.keys()]) if (key.startsWith(`${bindingId}:`)) this.avatarCache.delete(key);
  }

  /** Step 4, or a fix after the Nomi went missing: the Nomi that answers. It must be in the account's list now. */
  async chooseNomi(session: SetupSession, nomiId: string, voiceChoice?: string): Promise<void> {
    if (voiceChoice !== undefined && voiceChoice !== 'automatic' && !isVoiceChoice(voiceChoice)) throw new SetupError('voice_invalid', 'Choose a voice from the list.');
    if (!UUID.test(nomiId)) throw new SetupError('nomi_unknown', SAY.nomiNotInAccount);
    await this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['setup', 'ready', 'needs_attention']);
      if (binding.state === 'ready') throw new SetupError('wrong_step', SAY.wrongStep, 409);
      this.requireProof(session, binding);
      const nomi = (await this.nomiList(binding.id, true)).find(n => n.uuid.toLowerCase() === nomiId.toLowerCase());
      if (!nomi) throw new SetupError('nomi_not_in_account', SAY.nomiNotInAccount);
      await this.deps.store.updateBinding(binding.id, { nomiId: nomi.uuid, nomiName: nomi.name, ...(voiceChoice !== undefined ? { voiceChoice: voiceChoice === 'automatic' ? null : voiceChoice } : {}) });
      if(binding.state==='setup'&&await this.has(binding.id,'chert_grant')) {
        const current=await this.deps.store.getSetupSession(session.id);
        if(!current?.phoneVerifiedAt)throw new SetupError('phone_unproven',SAY.phoneUnproven,409);
        await this.finalize((await this.deps.store.getBinding(binding.id))!,new Date(this.now()));
      }
      if (binding.state === 'needs_attention' && (binding.reason === 'nomi_missing' || binding.reason === 'nomi_key_invalid')) await this.backToReady(binding);
      this.deps.log.info('setup_nomi_chosen', { binding_id: binding.id, nomi_id: nomi.uuid });
      if (binding.state !== 'setup' && binding.nomiId !== nomi.uuid) await this.notifyOwner({ ...binding, nomiName: nomi.name }, 'nomi');
    });
  }

  /** Save only a listed voice, under the same session and paired-phone proof as other settings. */
  async chooseVoice(session: SetupSession, choice: string): Promise<void> {
    if (choice !== 'automatic' && !isVoiceChoice(choice)) throw new SetupError('voice_invalid', 'Choose a voice from the list.');
    await this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['setup', 'ready', 'needs_attention']);
      this.requireProof(session, binding);
      await this.deps.store.updateBinding(binding.id, { voiceChoice: choice === 'automatic' ? null : choice });
    });
  }

  /** Step 5: the owner phone, then a pairing code to text from it. */
  async setPhone(session: SetupSession, raw: string): Promise<PairingCode> {
    const phone = normalizePhone(raw);
    if (!phone) throw new SetupError('phone_invalid', SAY.phoneInvalid);
    return this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['setup']);
      if (!binding.nomiId) throw new SetupError('wrong_step', SAY.wrongStep, 409);
      await this.deps.secrets.set(binding.id, 'owner_phone', phone);
      const updated = await this.deps.store.updateBinding(binding.id, { ownerLast4: last4(phone) });
      this.deps.log.info('setup_phone_saved', { binding_id: binding.id });
      const code = await this.issueCode(session, updated);
      // The setup can pair now: the supervisor starts its message loop without waiting for the next reconcile.
      this.deps.hooks.bindingChanged(binding.id);
      return code;
    });
  }

  /** A fresh pairing code; the previous one stops working. */
  async newPairingCode(session: SetupSession): Promise<PairingCode> {
    return this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['setup']);
      if (!binding.nomiId || !binding.ownerLast4 || !(await this.has(binding.id, 'owner_phone'))) throw new SetupError('wrong_step', SAY.wrongStep, 409);
      return this.issueCode(session, binding);
    });
  }

  private async issueCode(session: SetupSession, binding: Binding): Promise<PairingCode> {
    let code = '';
    for (let i = 0; i < PAIRING_LENGTH; i += 1) code += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
    const expiresAt = new Date(this.now() + PAIRING_TTL_MS);
    await this.deps.store.updateSetupSession(session.id, { pairingDigest: this.deps.sealer.digest(code, 'pairing'), pairingExpiresAt: expiresAt });
    this.deps.log.info('setup_pairing_code_issued', { binding_id: binding.id, session_id: session.id });
    return { code, expiresAt, lineNumber: binding.lineNumber, ownerLast4: binding.ownerLast4 };
  }

  // Pairing and finalize.

  /**
   * Called by the message loop with each new inbound text of a binding in setup. True when the text carries the
   * binding's live pairing code and came from the owner phone: the binding is then finalized and ready, and a
   * confirmation text is sent.
   */
  async tryPair(bindingId: string, message: PairingMessage): Promise<boolean> {
    if (!message.text) return false;
    const candidates = pairingCandidates(message.text);
    if (!candidates.length) return false;
    return this.locks.run(`binding:${bindingId}`, async () => {
      const { store, sealer, log } = this.deps;
      const binding = await store.getBinding(bindingId);
      if (!binding || binding.state !== 'setup' || !binding.ownerLast4 || !binding.nomiId || !binding.chertLineId || !binding.chertProjectId) return false;
      let session: SetupSession | undefined;
      for (const candidate of candidates) {
        const found = await store.findSetupSessionByPairing(sealer.digest(candidate, 'pairing'));
        if (found?.bindingId === bindingId) { session = found; break; }
      }
      if (!session) {
        log.info('setup_pair_refused', { binding_id: bindingId, message_id: message.id, reason: 'code' });
        return false;
      }
      if (!message.maskedRecipient || last4(message.maskedRecipient) !== binding.ownerLast4) {
        log.warn('setup_pair_refused', { binding_id: bindingId, message_id: message.id, reason: 'sender' });
        return false;
      }
      if (!session.pairingExpiresAt || session.pairingExpiresAt.getTime() <= this.now()) {
        log.info('setup_pair_refused', { binding_id: bindingId, message_id: message.id, reason: 'expired' });
        return false;
      }
      await store.updateSetupSession(session.id, {
        pairingDigest: null, pairingExpiresAt: null, phoneVerifiedAt: new Date(this.now()), expiresAt: new Date(this.now() + STATUS_SESSION_MS),
      });
      const ready = await this.finalize(binding, message.createdAt);
      await this.confirmPairing(ready, message.id);
      log.info('setup_paired', { binding_id: bindingId, message_id: message.id, reason: ready.reason });
      return true;
    });
  }

  /** Makes a paired binding ready: one Nomi per project, the line held for calls when voice is available. */
  private async finalize(binding: Binding, pairedAt: Date): Promise<Binding> {
    const { store, hooks } = this.deps;
    const older = (await store.listBindings(['ready', 'needs_attention']))
      .filter(b => b.id !== binding.id && b.chertProjectId === binding.chertProjectId);
    const ours = new Set(older.flatMap(b => (b.connectorBindingId ? [b.connectorBindingId] : [])));
    for (const old of older) await this.disconnect(old.id);
    const calls = this.voice ? await this.holdLine(binding, ours) : { reason: null, patch: {} };
    const ready = await store.updateBinding(binding.id, { ...calls.patch, state: 'ready', reason: calls.reason, messagesSince: pairedAt });
    hooks.bindingChanged(binding.id);
    return ready;
  }

  /**
   * Holds the binding's line for calls: enroll a connector binding and make it the line's active one. Another session
   * that is active and connected keeps the line (`line_taken`); one that is active but gone is replaced, with its id
   * as the expected binding. `ours` lists connector bindings of this project's older Nomi bindings, which may be taken.
   */
  private async holdLine(binding: Binding, ours: ReadonlySet<string>): Promise<{ reason: AttentionReason | null; patch: BindingPatch }> {
    const { control, secrets, log } = this.deps;
    const project = binding.chertProjectId, lineId = binding.chertLineId;
    if (!project || !lineId) return { reason: 'line_unavailable', patch: {} };
    const login = await this.secret(binding.id, 'chert_login');
    if (!login || (binding.chertLoginExpiresAt && binding.chertLoginExpiresAt.getTime() <= this.now())) return { reason: 'chert_login_expired', patch: {} };
    const failure = (error: unknown): AttentionReason =>
      error instanceof ChertError && (error.kind === 'unauthorized' || error.kind === 'forbidden') ? 'chert_login_expired'
        : error instanceof ChertError && error.kind === 'conflict' ? 'line_taken' : 'line_unavailable';
    try {
      const line = (await control.lines(login, project)).find(l => l.id === lineId);
      if (!line || !USABLE_LINE.has(line.status)) return { reason: 'line_unavailable', patch: {} };
      const active = (await control.connectors(login, project)).find(c => c.state === 'active' && c.scope.line_id === lineId);
      if (active && binding.connectorBindingId && active.scope.binding_id === binding.connectorBindingId) return { reason: null, patch: {} };
      if (active?.connected && !ours.has(active.scope.binding_id)) {
        log.info('setup_line_taken', { binding_id: binding.id, line_id: lineId, connector_binding_id: active.scope.binding_id });
        return { reason: 'line_taken', patch: {} };
      }
      const enrollment = await control.enroll(login, project, lineId, CONNECTOR_NAME);
      await secrets.set(binding.id, 'connector_connection', enrollment.credentials.connection);
      await secrets.set(binding.id, 'connector_recovery', enrollment.credentials.recovery);
      try {
        await control.activate(login, project, enrollment.scope.binding_id, active?.scope.binding_id ?? null, line.assignment_generation);
      } catch (error) {
        log.warn('setup_connector_activate_failed', { binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error' });
        await this.revokeQuietly(login, project, enrollment.scope.binding_id, binding.id);
        await secrets.set(binding.id, 'connector_connection', null);
        await secrets.set(binding.id, 'connector_recovery', null);
        return { reason: failure(error), patch: { connectorBindingId: null, connectorScope: null } };
      }
      if (binding.connectorBindingId && binding.connectorBindingId !== enrollment.scope.binding_id) {
        await this.revokeQuietly(login, project, binding.connectorBindingId, binding.id);
      }
      log.info('setup_line_held', { binding_id: binding.id, line_id: lineId, connector_binding_id: enrollment.scope.binding_id });
      return { reason: null, patch: { connectorBindingId: enrollment.scope.binding_id, connectorScope: { ...enrollment.scope } } };
    } catch (error) {
      log.warn('setup_hold_line_failed', { binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error' });
      return { reason: failure(error), patch: {} };
    }
  }

  private async revokeQuietly(login: string, project: string, connectorBindingId: string, bindingId: string): Promise<void> {
    try {
      await this.deps.control.revoke(login, project, connectorBindingId);
    } catch (error) {
      this.deps.log.warn('setup_connector_revoke_failed', { binding_id: bindingId, connector_binding_id: connectorBindingId, kind: error instanceof ChertError ? error.kind : 'error' });
    }
  }

  private async confirmPairing(binding: Binding, messageId: string): Promise<void> {
    const { control, store, log, hooks } = this.deps;
    const [apiKey, phone] = [await this.secret(binding.id, 'chert_api_key'), await this.secret(binding.id, 'owner_phone')];
    if (!apiKey || !phone || !binding.chertProjectId || !binding.chertLineId) return;
    const name = binding.nomiName ?? 'your Nomi';
    const calls = this.voice && Boolean(binding.connectorBindingId) && binding.reason === null;
    const text = calls ? `Paired with ${name}. Text here anytime, or call this number on FaceTime Audio.` : `Paired with ${name}. Text here anytime.`;
    const key = `nomi-pair-${this.deps.sealer.digest(`${binding.id}:${messageId}`, 'pair-confirm')}`;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await control.sendSharedMessage(apiKey, binding.chertProjectId, { lineId: binding.chertLineId, recipient: phone, text }, key);
        log.info('setup_pair_confirmed', { binding_id: binding.id });
        return;
      } catch (error) {
        if (error instanceof ChertError && error.ambiguous && attempt < 2) continue;
        log.warn('setup_pair_confirm_failed', { binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error' });
        if (error instanceof ChertError && (error.kind === 'unauthorized' || error.kind === 'forbidden')) {
          await store.updateBinding(binding.id, { state: 'needs_attention', reason: 'chert_key_invalid' });
          hooks.bindingChanged(binding.id);
        }
        return;
      }
    }
  }

  // Proving the paired phone again, and telling its owner about changes.

  /**
   * A code for a session that reached a paired binding by signing in again: texted from the paired phone, it proves
   * the person holds that phone, and only then may the session change the binding. Same format and life as a pairing
   * code; a new one replaces the session's previous one.
   */
  async newConfirmCode(session: SetupSession): Promise<PairingCode> {
    return this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['ready', 'needs_attention']);
      const current = await this.deps.store.getSetupSession(session.id);
      if (!current || current.phoneVerifiedAt || !binding.ownerLast4 || !(await this.has(binding.id, 'owner_phone'))) {
        throw new SetupError('wrong_step', SAY.wrongStep, 409);
      }
      const code = await this.issueCode(current, binding);
      this.arm(binding.id, current.id, this.deps.sealer.digest(code.code, 'pairing'), code.expiresAt.getTime());
      return code;
    });
  }

  private arm(bindingId: string, sessionId: string, digest: string, expiresAt: number): void {
    const now = this.now();
    const codes = new Map([...(this.armed.get(bindingId) ?? [])].filter(([, c]) => c.expiresAt > now && c.sessionId !== sessionId));
    codes.set(digest, { sessionId, expiresAt });
    while (codes.size > CONFIRM_CODES_PER_BINDING) codes.delete(codes.keys().next().value!);
    this.armed.set(bindingId, codes);
  }

  /**
   * Called by the message loop with each inbound text of a ready binding before it is journaled, and by `pollConfirm`.
   * True when the text carries a live confirmation code of a session of this binding and came from the paired phone:
   * that session is then proven, and the text is not for Nomi. A text that proved a phone stays true when seen again.
   */
  async tryConfirm(bindingId: string, message: PairingMessage): Promise<boolean> {
    const seen = `${bindingId}:${message.id}`;
    if (this.confirmedTexts.has(seen)) return true;
    const codes = this.armed.get(bindingId);
    if (!codes?.size || !message.text) return false;
    const now = this.now();
    const digest = pairingCandidates(message.text)
      .map(candidate => this.deps.sealer.digest(candidate, 'pairing'))
      .find(d => (codes.get(d)?.expiresAt ?? 0) > now);
    if (!digest) return false;
    return this.locks.run(`binding:${bindingId}`, async () => {
      if (this.confirmedTexts.has(seen)) return true;
      const { store, log } = this.deps;
      const binding = await store.getBinding(bindingId);
      if (!binding || (binding.state !== 'ready' && binding.state !== 'needs_attention') || !binding.ownerLast4) return false;
      if (!message.maskedRecipient || last4(message.maskedRecipient) !== binding.ownerLast4) {
        log.warn('setup_confirm_refused', { binding_id: bindingId, message_id: message.id, reason: 'sender' });
        return false;
      }
      const session = await store.findSetupSessionByPairing(digest);
      if (!session || session.bindingId !== bindingId || !session.pairingExpiresAt || session.pairingExpiresAt.getTime() <= this.now()) {
        this.armed.get(bindingId)?.delete(digest);
        log.info('setup_confirm_refused', { binding_id: bindingId, message_id: message.id, reason: 'expired' });
        return false;
      }
      await store.updateSetupSession(session.id, { pairingDigest: null, pairingExpiresAt: null, phoneVerifiedAt: new Date(this.now()) });
      this.armed.get(bindingId)?.delete(digest);
      this.confirmedTexts.set(seen, true);
      log.info('setup_phone_confirmed', { binding_id: bindingId, session_id: session.id, message_id: message.id });
      return true;
    });
  }

  /**
   * A binding that needs attention has no message loop, so while its page waits for a confirmation text it reads
   * Chert's list itself, at most every `TRIAL_POLL_MS`. A ready binding's loop does this instead.
   */
  async pollConfirm(current: SetupSession): Promise<void> {
    const expiresAt = current.pairingExpiresAt?.getTime() ?? 0;
    if (current.phoneVerifiedAt || !current.pairingDigest || expiresAt <= this.now()) return;
    const { store, control, log } = this.deps;
    const binding = await store.getBinding(current.bindingId);
    if (!binding || binding.state !== 'needs_attention' || !binding.chertProjectId || !binding.ownerLast4) return;
    const now = this.now();
    const last = this.lastConfirmPoll.get(current.id);
    if (last !== undefined && now - last < TRIAL_POLL_MS) return;
    this.lastConfirmPoll.set(current.id, now);
    this.arm(binding.id, current.id, current.pairingDigest, expiresAt);
    const apiKey = await this.secret(binding.id, 'chert_api_key');
    if (!apiKey) return;
    let items: SharedMessage[];
    try {
      items = await control.listSharedMessages(apiKey, binding.chertProjectId);
    } catch (error) {
      log.warn('setup_confirm_poll_failed', { session_id: current.id, binding_id: binding.id, kind: error instanceof ChertError ? error.kind : 'error' });
      return;
    }
    for (const m of items) {
      if (m.direction !== 'inbound' || !m.text || !m.masked_recipient) continue;
      if (binding.chertLineId && m.line_id && m.line_id !== binding.chertLineId) continue;
      const at = new Date(m.created_at);
      if (Number.isNaN(at.getTime())) continue;
      if (await this.tryConfirm(binding.id, { id: m.id, text: m.text, maskedRecipient: m.masked_recipient, createdAt: at })) return;
    }
  }

  /**
   * Texts the owner of a paired binding that its Nomi, a key, or the binding itself changed, with a link to this page.
   * Never names a key. Best effort: sent with the binding's Chert key, else with `otherKey` (the key it replaced, or
   * the one that replaced it), and retried once with the same idempotency key when Chert's answer was lost.
   */
  private async notifyOwner(binding: Binding, change: OwnerChange, otherKey?: string): Promise<void> {
    const { control, log } = this.deps;
    if ((binding.state !== 'ready' && binding.state !== 'needs_attention') || !binding.chertProjectId || !binding.chertLineId) return;
    const phone = await this.secret(binding.id, 'owner_phone');
    const keys = [...new Set([await this.secret(binding.id, 'chert_api_key'), otherKey])].filter((k): k is string => Boolean(k));
    if (!phone || !keys.length) return;
    const text = `Chert: ${this.changeSentence(binding, change)}`;
    this.noticeSeq += 1;
    const idempotencyKey = `nomi-change-${this.deps.sealer.digest(`${binding.id}:${change}:${this.now()}:${this.noticeSeq}`, 'owner-notice')}`;
    for (const apiKey of keys) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await control.sendSharedMessage(apiKey, binding.chertProjectId, { lineId: binding.chertLineId, recipient: phone, text }, idempotencyKey);
          log.info('setup_owner_notified', { binding_id: binding.id, change });
          return;
        } catch (error) {
          if (error instanceof ChertError && error.ambiguous && attempt < 2) continue;
          log.warn('setup_owner_notice_failed', { binding_id: binding.id, change, kind: error instanceof ChertError ? error.kind : 'error' });
          if (!(error instanceof ChertError && (error.kind === 'unauthorized' || error.kind === 'forbidden'))) return;
          break;
        }
      }
    }
  }

  private changeSentence(binding: Binding, change: OwnerChange): string {
    const page = this.deps.config.publicOrigin;
    const ask = (what: string) => `If you did not ${what}, open ${page} to check it.`;
    switch (change) {
      case 'nomi':
        return `${binding.nomiName ?? 'Another Nomi'} now answers your texts${this.voice ? ' and calls' : ''} on this line. ${ask('choose this')}`;
      case 'nomi_key':
        return `The Nomi API key of your Nomi link on this line was replaced. ${ask('do this')}`;
      case 'chert_key':
        return `The Chert API key of your Nomi link on this line was replaced. ${ask('do this')}`;
      case 'disconnected':
        return `Your Nomi was disconnected from this line, so texts${this.voice ? ' and calls' : ''} here no longer reach it. To link it again, open ${page}.`;
    }
  }

  // Status, fixes and disconnect.

  /** Tries again to hold the line for calls (after `line_taken`, `line_unavailable` or a new sign-in). */
  async recheckCalls(session: SetupSession): Promise<void> {
    await this.locks.run(`binding:${session.bindingId}`, async () => {
      const binding = await this.bindingFor(session, ['ready', 'needs_attention']);
      if (!this.voice) return;
      const calls = await this.holdLine(binding, new Set());
      const keyProblem = binding.state === 'needs_attention' && binding.reason !== null && !CALL_REASONS.has(binding.reason);
      await this.deps.store.updateBinding(binding.id, keyProblem ? calls.patch : { ...calls.patch, state: 'ready', reason: calls.reason });
      this.deps.hooks.bindingChanged(binding.id);
    });
  }

  /**
   * Disconnects a binding. In this order: the state becomes `disconnected` (no new work starts), the supervisor is told
   * (it stops the line holder and ends a live call), the connector binding is revoked (best effort), queued texts are
   * skipped, and every secret is removed. Conversations already saved in Nomi stay in Nomi.
   */
  async disconnect(bindingId: string): Promise<void> {
    await this.locks.run(`binding:${bindingId}`, async () => {
      const { store, log, hooks } = this.deps;
      const binding = await store.getBinding(bindingId);
      if (!binding) return;
      if (binding.state !== 'disconnected') await store.updateBinding(bindingId, { state: 'disconnected', reason: null });
      try {
        await hooks.bindingChanged(bindingId);
      } catch (error) {
        log.error('setup_binding_changed_hook_failed', { binding_id: bindingId, error });
      }
      const login = await this.secret(bindingId, 'chert_login').catch(()=>undefined);
      if (login && binding.connectorBindingId && binding.chertProjectId) {
        await this.revokeQuietly(login, binding.chertProjectId, binding.connectorBindingId, bindingId);
      }
      let skipped = 0;
      for (let round = 0; round < 100; round += 1) {
        const queued = await store.listInbound(bindingId, ['queued'], 200);
        if (!queued.length) break;
        for (const message of queued) {
          if (await store.transitionInbound(bindingId, message.chertMessageId, ['queued'], { state: 'skipped', outcome: 'disconnected', textSealed: null })) skipped += 1;
        }
      }
      // The owner hears of it while the line and the key to text them are still here; a setup never paired has no owner.
      await this.notifyOwner(binding, 'disconnected').catch(()=>log.warn('setup_disconnect_notice_failed',{binding_id:bindingId}));
      const grant=await this.deps.secrets.get(bindingId,'chert_grant');
      if(grant)await this.deps.control.revokeGrant((JSON.parse(grant) as NomiGrant).refresh);
      await store.clearSecrets(bindingId);
      this.nomiCache.delete(bindingId);
      this.allowanceCache.delete(bindingId);
      this.dropAvatars(bindingId);
      log.info('setup_disconnected', { binding_id: bindingId, skipped });
    });
  }

  /** Everything a page shows for this session, or the start page without one. */
  async view(session: SetupSession | undefined, options: { limits?: boolean } = {}): Promise<SetupView> {
    const view: SetupView = {
      simpleSignup:Boolean(this.deps.config.simpleSignup),
      step: 'start', notice: null, voice: this.voice, voiceChoice: null, signIn: null, trial: null, lineNumber: null, ownerLast4: null, nomi: null,
      pairing: { active: false, expiresAt: null }, state: null, reason: null, calls: this.voice ? 'unavailable' : 'off', loginExpiresAt: null, limits: null,
      limited: false,
    };
    if (!session) return view;
    const binding = await this.deps.store.getBinding(session.bindingId);
    if (!binding) return view;
    view.managedAuthorization=await this.has(binding.id,'chert_grant');
    view.notice = this.notices.get(session.id) ?? null;
    view.state = binding.state;
    view.reason = binding.reason;
    view.voiceChoice = binding.voiceChoice;
    view.lineNumber = binding.lineNumber;
    view.ownerLast4 = binding.ownerLast4;
    view.nomi = binding.nomiId ? { id: binding.nomiId, name: binding.nomiName ?? 'Your Nomi' } : null;
    view.loginExpiresAt = binding.chertLoginExpiresAt;
    view.calls = !this.voice ? 'off' : binding.reason === 'line_taken' ? 'held_elsewhere'
      : binding.state === 'ready' && binding.connectorBindingId && binding.reason === null ? 'on' : 'unavailable';
    const pending = this.openPending(session);
    if (pending && pending.e > this.now()) {
      view.step = 'signin';
      view.signIn = { userCode: pending.u, url: pending.v, expiresAt: new Date(pending.e), intervalMs: pending.i * 1000 };
      return view;
    }
    if (binding.state === 'disconnected') {
      view.step = 'disconnected';
      return view;
    }
    if (binding.state === 'ready' || binding.state === 'needs_attention') {
      view.step = 'status';
      if (!session.phoneVerifiedAt) {
        view.limited = true;
        const expiresAt = session.pairingDigest ? session.pairingExpiresAt : null;
        view.pairing = { active: Boolean(expiresAt && expiresAt.getTime() > this.now()), expiresAt };
        // The waiting page asks often, so a code issued before a restart is known again within seconds.
        if (view.pairing.active) this.arm(binding.id, session.id, session.pairingDigest!, expiresAt!.getTime());
      }
    } else if (!binding.chertProjectId || !(await this.has(binding.id, 'chert_login'))) {
      view.step = 'start';
    } else if (!binding.chertLineId) {
      const trial = this.openTrial(session);
      if (trial?.i && trial.u && !this.trialEnded(trial)) {
        view.step = 'trial_verify';
        view.trial = { verificationUrl: trial.u, expiresAt: trial.e === null ? null : new Date(trial.e) };
      } else {
        view.step = 'trial_line';
      }
    } else if (!(await this.has(binding.id, 'chert_api_key'))) {
      view.step = 'chert_key';
    } else if (!(await this.has(binding.id, 'nomi_api_key'))) {
      view.step = 'nomi_key';
    } else if (!binding.nomiId) {
      view.step = 'choose';
    } else if (!binding.ownerLast4 || !(await this.has(binding.id, 'owner_phone'))) {
      view.step = 'phone';
    } else {
      view.step = 'pair';
      const expiresAt = session.pairingDigest ? session.pairingExpiresAt : null;
      view.pairing = { active: Boolean(expiresAt && expiresAt.getTime() > this.now()), expiresAt };
    }
    if (options.limits !== false && ['phone', 'pair', 'status'].includes(view.step)) view.limits = await this.limits(binding);
    return view;
  }

  private async limits(binding: Binding): Promise<Limits | null> {
    let allowance: Allowance | undefined;
    const cached = this.allowanceCache.get(binding.id);
    if (cached && this.now() - cached.at < ALLOWANCE_TTL_MS) {
      allowance = cached.allowance;
    } else {
      const login = await this.secret(binding.id, 'chert_login');
      if (!login || !binding.chertProjectId) return null;
      try {
        allowance = await this.deps.control.allowance(login, binding.chertProjectId);
      } catch {
        allowance = undefined;
      }
      this.allowanceCache.set(binding.id, { at: this.now(), allowance });
    }
    if (!allowance) return null;
    const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const endsAt = typeof allowance.trial_ends_at === 'string' ? new Date(allowance.trial_ends_at) : null;
    const plan = typeof allowance.plan === 'string' ? allowance.plan : null;
    return {
      plan,
      trial: plan === 'trial' || number(allowance.trial_minutes_left) !== null,
      minutesLeft: number(allowance.minutes_left),
      dailyMinutes: number(allowance.daily_minutes),
      trialMinutesLeft: number(allowance.trial_minutes_left),
      trialEndsAt: endsAt && !Number.isNaN(endsAt.getTime()) ? endsAt : null,
    };
  }

  /** Counts for the operator route: states and reasons, and binding ids only. */
  async operatorSummary(): Promise<OperatorSummary> {
    const all = await this.deps.store.listBindings(['setup', 'ready', 'needs_attention', 'disconnected']);
    const states: Record<BindingState, number> = { setup: 0, ready: 0, needs_attention: 0, disconnected: 0 };
    const reasons: Partial<Record<AttentionReason, number>> = {};
    for (const binding of all) {
      states[binding.state] += 1;
      if (binding.reason && binding.state !== 'disconnected') reasons[binding.reason] = (reasons[binding.reason] ?? 0) + 1;
    }
    return {
      states, reasons,
      bindings: all.filter(b => b.state !== 'disconnected').map(b => ({ id: b.id, state: b.state, reason: b.reason })),
    };
  }

  // Helpers.

  private async bindingFor(session: SetupSession, states: BindingState[]): Promise<Binding> {
    const binding = await this.deps.store.getBinding(session.bindingId);
    if (!binding) throw new SetupError('session_ended', SAY.sessionEnded, 401);
    if (!states.includes(binding.state)) throw new SetupError('wrong_step', SAY.wrongStep, 409);
    return binding;
  }

  private async backToReady(binding: Binding): Promise<void> {
    await this.deps.store.updateBinding(binding.id, { state: 'ready', reason: null });
    this.deps.hooks.bindingChanged(binding.id);
    this.deps.log.info('binding_ready_again', { binding_id: binding.id });
  }

  private async has(bindingId: string, name: SecretName): Promise<boolean> {
    if((name==='chert_login'||name==='chert_api_key')&&await this.deps.store.getSecret(bindingId,'chert_grant')!==undefined)return true;
    return (await this.deps.store.getSecret(bindingId, name)) !== undefined;
  }

  /** A secret in plain, or undefined when it is missing or no longer opens. */
  private async secret(bindingId: string, name: SecretName): Promise<string | undefined> {
    try {
      return await this.deps.secrets.get(bindingId, name);
    } catch (error) {
      if (error instanceof SealError) {
        this.deps.log.error('secret_unreadable', { binding_id: bindingId, field: name });
        return undefined;
      }
      throw error;
    }
  }
}
