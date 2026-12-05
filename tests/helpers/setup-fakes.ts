import { randomUUID } from 'node:crypto';
import { ChertControl } from '../../src/chert/control.js';
import type { Config } from '../../src/config.js';
import { Secrets } from '../../src/core/secrets.js';
import { SetupService, type SetupDeps } from '../../src/core/setup.js';
import { createLogger } from '../../src/log.js';
import { NomiClient } from '../../src/nomi/client.js';
import { Sealer } from '../../src/seal.js';
import { MemoryStore } from '../../src/store/memory.js';
import type { SetupSession } from '../../src/store/types.js';
import { createApp } from '../../src/web/app.js';

/** Synthetic credentials and ids. None is real. */
export const TOKENS = {
  device: `fdc_${'d'.repeat(43)}`,
  login: `ftu_${'L'.repeat(43)}`,
  connection: `ftc_${'C'.repeat(43)}`,
  recovery: `ftc_${'R'.repeat(43)}`,
  apiKey: `ftk_${'K'.repeat(64)}`,
  readOnlyKey: `ftk_${'Q'.repeat(64)}`,
};
export const PROJECT = '11111111-1111-4111-8111-111111111111';
export const LINE = '22222222-2222-4222-8222-222222222222';
export const NOMI_KEY = '33333333-3333-4333-8333-333333333333';
export const NOMI_A = '44444444-4444-4444-8444-444444444444';
export const NOMI_B = '55555555-5555-4555-8555-555555555555';
export const OWNER_PHONE = '+14155550100';
export const LINE_NUMBER = '+16505550123';
export const CHERT_ORIGIN = 'https://app.trychert.com';
export const NOMI_ORIGIN = 'https://api.nomi.ai';
export const START = new Date('2026-11-30T12:00:00Z');
/** When a fake trial line request (Chert onboarding session) ends: an hour after START. */
export const ONBOARDING_EXPIRES = '2026-11-30T13:00:00.000Z';
/** What no response body or log line may contain. */
export const CREDENTIAL_PATTERN = /ftu_|ftc_|ftk_|eyJ|sk-/;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown, status = 200) => json(status, { data, request_id: 'req_test' });
const refusal = (status: number, code: string) => json(status, { error: { code, message: code } });

export interface Recorded { method: string; path: string; auth: string | null; project: string | null; idempotency: string | null; body: any }

export type OnboardingStatus = 'awaiting_verification' | 'ready' | 'demo_running' | 'complete' | 'cancelled' | 'expired';
export interface FakeOnboarding { id: string; key: string; status: OnboardingStatus }

/** Chert's control plane, enough of it for setup. */
export class FakeChert {
  login: 'pending' | 'approved' | 'expired' = 'pending';
  role = 'owner';
  lines: any[] = [{ id: LINE, display_name: LINE_NUMBER, phone_number: LINE_NUMBER, status: 'available', assignment_generation: 7 }];
  allowance: any = { shared: true, plan: 'trial', trial_minutes_left: 25, trial_ends_at: '2026-12-14T00:00:00Z' };
  connectors: any[] = [];
  apiKeys = new Map<string, number>([[TOKENS.apiKey, 200], [TOKENS.readOnlyKey, 403]]);
  /** What the shared message list returns, newest first as Chert lists it. */
  messages: any[] = [];
  activateStatus = 200;
  sendStatus = 200;
  calls: Recorded[] = [];
  enrolled: string[] = [];
  onCall: (call: Recorded) => void = () => {};
  /** True drops the answer after Chert acted on the request, as a lost connection would. */
  dropAnswer: (call: Recorded) => boolean = () => false;
  /** Trial line requests by id. A start with a known idempotency key returns the same request. */
  onboardings = new Map<string, FakeOnboarding>();
  onboardingRefusal: { status: number; code: string } | null = null;
  /** Where the verification page lives; Chert's own origin unless a test moves it. */
  verificationOrigin: string | undefined;
  /** The line a trial gives the project, listed from the start of the request. */
  trialLine: any = { id: LINE, display_name: LINE_NUMBER, phone_number: LINE_NUMBER, status: 'available', assignment_generation: 7 };

  constructor(readonly origin = CHERT_ORIGIN) {}

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const call: Recorded = {
      method: init.method ?? 'GET', path: url.pathname, auth: headers.get('authorization'), project: headers.get('x-chert-project-id'),
      idempotency: headers.get('idempotency-key'), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    this.calls.push(call);
    this.onCall(call);
    const response = this.route(call);
    if (this.dropAnswer(call)) throw new TypeError('fetch failed');
    return response;
  }) as typeof fetch;

  private route(call: Recorded): Response {
    const key = `${call.method} ${call.path}`;
    if(key==='POST /api/v1/nomi/logins')return ok({device_code:TOKENS.device,user_code:'ABCD-EFGH',verification_url:`${this.origin}/connect/nomi`,verification_url_complete:`${this.origin}/connect/nomi?code=ABCD-EFGH&request=${PROJECT}`,expires_in:1800,interval:2});
    if(key==='POST /api/v1/nomi/token'||key==='POST /api/v1/nomi/refresh') {
      if(this.login==='pending')return ok({status:'pending'},202);
      if(this.login==='expired')return refusal(401,'nomi_invalid');
      return ok({status:'approved',authorization:'nomi',access_token:'fna_'+'a'.repeat(43),refresh_token:'fnr_'+'r'.repeat(43),project:{id:PROJECT,name:'Nomi'},line_id:LINE,owner_phone:OWNER_PHONE,expires_in:900});
    }
    if(key==='POST /api/v1/nomi/revoke')return ok({revoked:true});
    if(key==='POST /api/v1/nomi/request') {
      if(call.body.body?.action==='adopt')return ok({adopted:true});
      return this.route({...call,method:call.body.method,path:call.body.path,body:call.body.body,idempotency:call.body.idempotency_key??null,project:PROJECT,auth:`Bearer ${call.body.path==='/api/v1/shared-messages'?TOKENS.apiKey:TOKENS.login}`});
    }
    if (key === 'POST /api/v1/cli/logins') {
      return ok({ device_code: TOKENS.device, user_code: 'ABCD-EFGH', verification_url: `${this.origin}/cli/login`,
        verification_url_complete: `${this.origin}/cli/login?code=ABCD-EFGH`, expires_in: 600, interval: 5 });
    }
    if (key === 'POST /api/v1/cli/logins/token') {
      if (this.login === 'pending') return ok({ status: 'pending' }, 202);
      if (this.login === 'expired') return refusal(410, 'expired_token');
      // Chert hands the credential over once.
      this.login = 'expired';
      return ok({ status: 'approved', access_token: TOKENS.login, project: { id: PROJECT, name: 'Test project' }, expires_in: 30 * 24 * 3600 });
    }
    if (key === 'GET /api/v1/shared-messages' || key === 'POST /api/v1/shared-messages') {
      const status = this.apiKeys.get(call.auth?.replace(/^Bearer /, '') ?? '') ?? 401;
      if (status !== 200) return refusal(status, 'refused');
      if (call.method === 'GET') return ok({ items: this.messages });
      if (this.sendStatus !== 200) return refusal(this.sendStatus, 'refused');
      return ok({ id: 'out-1', state: 'queued' });
    }
    if (call.auth !== `Bearer ${TOKENS.login}` || call.project !== PROJECT) return refusal(401, 'unauthorized');
    if (key === 'GET /api/v1/cli/whoami') return ok({ role: this.role, project: { id: PROJECT, name: 'Test project' } });
    if (key === 'GET /api/v1/lines') return ok({ items: this.lines });
    if (key === 'GET /api/v1/allowance') return this.allowance ? ok(this.allowance) : refusal(404, 'not_found');
    if (key === 'GET /api/v1/connectors') return ok(this.connectors);
    if (key === 'POST /api/v1/onboarding') {
      if (this.onboardingRefusal) return refusal(this.onboardingRefusal.status, this.onboardingRefusal.code);
      let session = [...this.onboardings.values()].find(o => o.key === call.idempotency);
      if (!session) {
        session = { id: randomUUID(), key: call.idempotency ?? '', status: 'awaiting_verification' };
        this.onboardings.set(session.id, session);
        if (!this.lines.some(l => l.id === this.trialLine.id)) this.lines.push({ ...this.trialLine });
      }
      return ok(this.onboardingView(session), 201);
    }
    const onboarding = /^\/api\/v1\/onboarding\/([^/]+)$/.exec(call.path);
    if (call.method === 'GET' && onboarding) {
      const session = this.onboardings.get(decodeURIComponent(onboarding[1]!));
      return session ? ok(this.onboardingView(session)) : refusal(404, 'onboarding_not_found');
    }
    if (key === 'POST /api/v1/connectors') {
      const action = call.body?.action;
      if (action === 'enroll') {
        const id = randomUUID();
        this.enrolled.push(id);
        return ok({ scope: this.scope(id), state: 'standby', credentials: { connection: TOKENS.connection, recovery: TOKENS.recovery } });
      }
      if (action === 'activate') return this.activateStatus === 200 ? ok({ state: 'active' }) : refusal(this.activateStatus, 'binding_changed');
      if (action === 'revoke' || action === 'drain') return ok({ state: action === 'revoke' ? 'revoked' : 'draining' });
    }
    return refusal(404, 'not_found');
  }

  /** Moves every trial line request to a status, as the person verifying (or not) would. */
  setOnboardings(status: OnboardingStatus): void {
    for (const session of this.onboardings.values()) session.status = status;
  }

  verificationUrl(id: string): string {
    return `${this.verificationOrigin ?? this.origin}/cli/onboarding?session=${id}&project=${PROJECT}`;
  }

  private onboardingView(session: FakeOnboarding) {
    return { id: session.id, status: session.status, expires_at: ONBOARDING_EXPIRES, verification_url: this.verificationUrl(session.id),
      line: { id: this.trialLine.id, receiving_number: this.trialLine.phone_number } };
  }

  scope(bindingId: string) {
    return { project_id: PROJECT, line_id: LINE, binding_id: bindingId, binding_epoch: 1, instance_id: 'instance-1', connection_generation: 0, session_mode: 'byor' };
  }

  find(method: string, path: string, action?: string): Recorded[] {
    return this.calls.filter(c => c.method === method && c.path === path && (action === undefined || c.body?.action === action));
  }
}

/** The Nomi API, enough of it for setup. */
export class FakeNomi {
  keys = new Set([NOMI_KEY]);
  nomis: any[] = [
    { uuid: NOMI_A, name: 'Ava', gender: 'Female', relationshipType: 'Friend', created: '2026-01-01T00:00:00Z' },
    { uuid: NOMI_B, name: 'Bo', gender: 'Male', relationshipType: 'Mentor', created: '2026-01-02T00:00:00Z' },
  ];
  calls: Array<{ path: string; auth: string | null }> = [];

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get('authorization');
    this.calls.push({ path: url.pathname, auth });
    if (!auth || !this.keys.has(auth)) return json(401, { error: { type: 'InvalidAPIKey' } });
    if (url.pathname === '/v1/nomis') return json(200, { nomis: this.nomis });
    const avatar = /^\/v1\/nomis\/([^/]+)\/avatar$/.exec(url.pathname);
    if (avatar && this.nomis.some(n => n.uuid === avatar[1])) {
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/webp' } });
    }
    return json(404, { error: { type: 'NomiNotFound' } });
  }) as typeof fetch;
}

export function makeConfig(options: { voice?: boolean; publicOrigin?: string; operatorToken?: string } = {}): Config {
  return {
    port: 8080,
    publicOrigin: options.publicOrigin ?? 'http://localhost:8080',
    databaseUrl: undefined,
    sealKeys: new Map(),
    chertOrigin: CHERT_ORIGIN,
    relayOrigin: 'https://relay.example.test',
    nomiOrigin: NOMI_ORIGIN,
    livekit: options.voice ? { url: 'wss://livekit.example.test', apiKey: 'lk-test', apiSecret: 'lk-test-secret' } : undefined,
    openaiApiKey: options.voice ? 'speech-test-key' : undefined,
    voice: { sttModel: 'stt', ttsModel: 'tts', ttsVoice: 'voice', thinkingCueMs: 3000, sttStreaming: false },
    pollIntervalMs: 2000,
    operatorToken: options.operatorToken,
  };
}

export type Harness = ReturnType<typeof harness>;

export function harness(options: { voice?: boolean; publicOrigin?: string; operatorToken?: string; hooks?: SetupDeps['hooks'] } = {}) {
  const clock = { t: START.getTime() };
  const now = () => new Date(clock.t);
  const config = makeConfig(options);
  const sealer = new Sealer(new Map([[1, Buffer.alloc(32, 7)]]));
  const store = new MemoryStore();
  const chert = new FakeChert();
  const nomi = new FakeNomi();
  const control = new ChertControl(CHERT_ORIGIN, chert.fetch);
  const secrets = new Secrets(store, sealer,control);
  const logs: string[] = [];
  const log = createLogger(line => logs.push(line));
  const changed: string[] = [];
  const hooks = options.hooks ?? { bindingChanged: (id: string) => { changed.push(id); } };
  const setup = new SetupService({
    store, secrets, sealer, control, config, log, hooks, clock: now,
    nomi: apiKey => new NomiClient({ apiKey, origin: NOMI_ORIGIN, fetch: nomi.fetch }),
  });
  const app = createApp({ setup, sealer, config, log, clock: now });
  return {
    clock, now, config, sealer, store, secrets, chert, nomi, control, logs, log, changed, setup, app,
    advance(ms: number) { clock.t += ms; },
  };
}

/** Signs in through the service: start, approve, poll. */
export async function signedIn(h: Harness): Promise<SetupSession> {
  const started = await h.setup.startSignIn(undefined);
  h.chert.login = 'approved';
  const result = await h.setup.pollSignIn(started);
  if (result.status !== 'approved') throw new Error(`sign-in ${result.status}`);
  return result.session;
}

/** Signed in to a project without a line: the next step is the trial line. */
export async function atTrial(h: Harness): Promise<SetupSession> {
  h.chert.lines = [];
  return signedIn(h);
}

/** Through the Nomi choice: the next step is the phone. */
export async function atPhone(h: Harness): Promise<SetupSession> {
  const session = await signedIn(h);
  await h.setup.setChertApiKey(session, TOKENS.apiKey);
  await h.setup.setNomiKey(session, NOMI_KEY);
  await h.setup.chooseNomi(session, NOMI_A);
  return session;
}

/** A phone set and a live code. */
export async function atPair(h: Harness) {
  const session = await atPhone(h);
  const code = await h.setup.setPhone(session, '+1 (415) 555-0100');
  return { session, code };
}

/** Signs in again to the project of a paired binding: a session that has not proved the phone. */
export async function signedInAgain(h: Harness): Promise<SetupSession> {
  const started = await h.setup.startSignIn(undefined);
  h.chert.login = 'approved';
  const result = await h.setup.pollSignIn(started);
  if (result.status !== 'approved') throw new Error(`sign-in ${result.status}`);
  return result.session;
}

/** Paired and ready. */
export async function ready(h: Harness) {
  const { session, code } = await atPair(h);
  const paired = await h.setup.tryPair(session.bindingId, { id: 'in-1', text: code.code, maskedRecipient: '•••0100', createdAt: h.now() });
  if (!paired) throw new Error('pairing failed');
  // The session as stored now: pairing proved the phone on it.
  return (await h.store.getSetupSession(session.id))!;
}
