import { z } from 'zod';

/**
 * Chert's control plane (app.trychert.com), with the two credentials the connector holds for a project:
 * - the sign-in credential (`ftu_`) from Chert's browser device login. It acts as the approving owner or admin, on the
 *   paths a command-line login may use: connectors, lines, allowance, calls, call rooms. It lasts 30 days.
 * - a project API key (`ftk_`), for the Shared and trial message routes, which a sign-in credential may not use.
 * Every answer is `{ data, request_id }`; every refusal is `{ error: { code, message } }`.
 */

/** The longest text Chert sends in one Shared message. A longer reply is split by the message loop before it gets here. */
export const CHERT_MAX_TEXT = 4000;

export type ChertErrorKind = 'unauthorized' | 'forbidden' | 'not_found' | 'conflict' | 'invalid' | 'rate_limited' | 'server' | 'network';

export class ChertError extends Error {
  /** `retryAfterMs`: how long Chert asked the caller to wait (its Retry-After header), when it said. */
  constructor(readonly kind: ChertErrorKind, readonly status: number | undefined, readonly code: string | undefined, readonly retryAfterMs?: number) {
    super(`chert ${kind}${code ? ` (${code})` : ''}`);
    this.name = 'ChertError';
  }
  /** True when Chert may have acted on the request (a send whose answer was lost). Retry only with the same key. */
  get ambiguous(): boolean {
    return this.kind === 'network' || this.kind === 'server';
  }
}

const uuid = z.string().uuid();
export const scopeSchema = z.object({
  project_id: z.string(), line_id: z.string(), binding_id: z.string(), binding_epoch: z.number().int().nonnegative(),
  instance_id: z.string(), connection_generation: z.number().int().nonnegative(), session_mode: z.enum(['byor', 'create-room']).optional(),
});
export type Scope = z.infer<typeof scopeSchema>;

export const lineSchema = z.object({
  id: uuid, display_name: z.string().nullish(), phone_number: z.string().nullish(), masked_identity: z.string().nullish(),
  status: z.string(), inbound_policy: z.string().nullish(), default_assistant_id: z.string().nullish(),
  current_call_id: z.string().nullish(), assignment_generation: z.number().int().nonnegative(),
});
export type Line = z.infer<typeof lineSchema>;

export const connectorSchema = z.object({
  name: z.string(), scope: scopeSchema, state: z.enum(['standby', 'active', 'draining', 'revoked']), connected: z.boolean(),
});
export type Connector = z.infer<typeof connectorSchema>;

const credentialsSchema = z.object({
  connection: z.string().regex(/^ftc_[A-Za-z0-9_-]{43}$/), recovery: z.string().regex(/^ftc_[A-Za-z0-9_-]{43}$/),
});
export interface Enrollment { scope: Scope; credentials: z.infer<typeof credentialsSchema> }

export const sharedMessageSchema = z.object({
  id: z.string().min(1).max(200),
  line_id: z.string().nullish(),
  direction: z.string(),
  state: z.string().nullish(),
  masked_recipient: z.string().nullish(),
  text: z.string().nullish(),
  created_at: z.string(),
  attachments: z.array(z.unknown()).nullish(),
});
export type SharedMessage = z.infer<typeof sharedMessageSchema>;

export const allowanceSchema = z.object({
  shared: z.boolean().nullish(), plan: z.string().nullish(), minutes_left: z.number().nullish(),
  trial_minutes_left: z.number().nullish(), chert_rooms: z.boolean().nullish(),
}).passthrough();
export type Allowance = z.infer<typeof allowanceSchema>;

const onboardingSchema = z.object({
  id: uuid,
  status: z.enum(['awaiting_verification', 'ready', 'demo_running', 'complete', 'cancelled', 'expired']),
  expires_at: z.string(),
  verification_url: z.string().url(),
  line: z.object({ id: z.string().nullish(), receiving_number: z.string().nullish() }).nullish(),
});

/**
 * A Shared trial onboarding session. `awaiting_verification`: the person verifies their phone on `verificationUrl`.
 * `ready`, `demo_running` and `complete` all mean the phone is verified and the line is the project's.
 */
export interface Onboarding {
  id: string;
  status: z.infer<typeof onboardingSchema>['status'];
  expiresAt: string;
  verificationUrl: string;
  lineId: string | null;
  receivingNumber: string | null;
}

export interface LoginStart {
  deviceCode: string; userCode: string; verificationUrl: string; verificationUrlComplete: string; expiresIn: number; interval: number;
}
export type LoginPoll =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'approved'; accessToken: string; projectId: string; projectName: string | null; expiresIn: number; grant?: NomiGrant };

export interface NomiGrant { access: string; refresh: string; expiresAt: number; projectId: string; lineId: string; phone: string }
const approvedNomi=z.object({status:z.literal('approved'),authorization:z.literal('nomi'),access_token:z.string().regex(/^fna_[A-Za-z0-9_-]{43}$/),refresh_token:z.string().regex(/^fnr_[A-Za-z0-9_-]{43}$/),expires_in:z.number().int().positive().max(900),project:z.object({id:uuid,name:z.string().nullish()}),line_id:uuid,owner_phone:z.string().regex(/^\+[1-9][0-9]{7,14}$/)});

export type CallReadiness = 'waiting' | 'ready' | 'terminal';
export interface SharedMessageTarget { lineId: string; recipient: string }
export const standardReactionSchema = z.enum(['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']);
export type StandardReaction = z.infer<typeof standardReactionSchema>;
export interface SharedMessageCapabilities { typing: boolean; reactions: boolean; reason?: string }

export class ChertControl {
  private readonly fetchImpl: typeof fetch;

  constructor(readonly origin: string, fetchImpl?: typeof fetch, private readonly nomiClientSecret?: string) {
    this.fetchImpl = fetchImpl ?? fetch;
  }

  // Browser sign-in (device login). No credential.

  async startLogin(deviceName: string, nomi=false): Promise<LoginStart> {
    const data = z.object({
      device_code: z.string().regex(/^fdc_[A-Za-z0-9_-]{43}$/), user_code: z.string().max(20),
      verification_url: z.string().url(), verification_url_complete: z.string().url(),
      expires_in: z.number().int().positive().max(3600), interval: z.number().int().positive().max(60),
    }).safeParse(await this.request('POST', nomi?'/api/v1/nomi/logins':'/api/v1/cli/logins', { body: nomi?{}:{ device_name: deviceName } }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
    const { verification_url: page, verification_url_complete: direct } = data.data;
    // The page must be Chert's own: a sign-in link pointing elsewhere is not shown to the person.
    if (new URL(page).origin !== new URL(this.origin).origin || new URL(direct).origin !== new URL(this.origin).origin) {
      throw new ChertError('invalid', 200, 'login_origin_mismatch');
    }
    return { deviceCode: data.data.device_code, userCode: data.data.user_code, verificationUrl: page,
      verificationUrlComplete: direct, expiresIn: data.data.expires_in, interval: data.data.interval };
  }

  async pollLogin(deviceCode: string, nomi=false): Promise<LoginPoll> {
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(nomi?'/api/v1/nomi/token':'/api/v1/cli/logins/token', this.origin), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json',...(nomi&&this.nomiClientSecret?{'x-chert-nomi-client':this.nomiClientSecret}:{}) }, body: JSON.stringify({ device_code: deviceCode }),
      });
    } catch {
      return { status: 'pending' };
    }
    if (response.status === 404 || response.status === 410) { await response.body?.cancel(); return { status: 'expired' }; }
    if (response.status === 202 || response.status === 408 || response.status === 429 || response.status >= 500) {
      await response.body?.cancel(); return { status: 'pending' };
    }
    if (response.status !== 200) throw await this.refusal(response);
    const answer = (await this.json(response) as { data?: unknown })?.data as { status?: unknown } | undefined;
    if (answer?.status === 'pending') return { status: 'pending' };
    if(nomi) {
      const parsed=approvedNomi.safeParse(answer);
      if(!parsed.success)throw new ChertError('invalid',200,'response_invalid');
      const g=this.grant(parsed.data);
      return {status:'approved',accessToken:g.access,projectId:g.projectId,projectName:parsed.data.project.name??null,expiresIn:parsed.data.expires_in,grant:g};
    }
    const approved = z.object({
      status: z.literal('approved'), access_token: z.string().regex(/^ftu_[A-Za-z0-9_-]{43}$/),
      project: z.object({ id: uuid, name: z.string().nullish() }), expires_in: z.number().int().positive(),
    }).safeParse(answer);
    if (!approved.success) throw new ChertError('invalid', 200, 'response_invalid');
    return { status: 'approved', accessToken: approved.data.access_token, projectId: approved.data.project.id,
      projectName: approved.data.project.name ?? null, expiresIn: approved.data.expires_in };
  }

  private grant(data:z.infer<typeof approvedNomi>):NomiGrant {
    return {access:data.access_token,refresh:data.refresh_token,expiresAt:Date.now()+data.expires_in*1000,projectId:data.project.id,lineId:data.line_id,phone:data.owner_phone};
  }
  async refreshGrant(refresh:string):Promise<NomiGrant> {
    const data=approvedNomi.safeParse(await this.request('POST','/api/v1/nomi/refresh',{body:{refresh_token:refresh}}));
    if(!data.success)throw new ChertError('invalid',200,'response_invalid');
    return this.grant(data.data);
  }
  async revokeGrant(token:string):Promise<void> {
    await this.request('POST','/api/v1/nomi/revoke',{body:{token}});
  }
  async adoptGrant(access:string,binding:string,connection:string):Promise<void> {
    await this.request('POST','/api/v1/connectors',{token:access,body:{action:'adopt',binding_id:binding,connection}});
  }

  // Sign-in credential (ftu_) or API key.

  async whoami(login: string, project: string): Promise<{ role: string; projectId: string; projectName: string | null }> {
    const me = z.object({ role: z.string(), project: z.object({ id: uuid, name: z.string().nullish() }) })
      .safeParse(await this.request('GET', '/api/v1/cli/whoami', { token: login, project }));
    if (!me.success || me.data.project.id !== project) throw new ChertError('invalid', 200, 'response_invalid');
    return { role: me.data.role, projectId: me.data.project.id, projectName: me.data.project.name ?? null };
  }

  async lines(token: string, project: string): Promise<Line[]> {
    const data = z.object({ items: z.array(lineSchema) }).safeParse(await this.request('GET', '/api/v1/lines?limit=100', { token, project }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
    return data.data.items;
  }

  async allowance(token: string, project: string): Promise<Allowance | undefined> {
    try {
      const data = allowanceSchema.safeParse(await this.request('GET', '/api/v1/allowance', { token, project }));
      return data.success ? data.data : undefined;
    } catch (error) {
      if (error instanceof ChertError && (error.kind === 'not_found' || error.kind === 'forbidden')) return undefined;
      throw error;
    }
  }

  async connectors(login: string, project: string): Promise<Connector[]> {
    const data = z.array(connectorSchema).safeParse(await this.request('GET', '/api/v1/connectors', { token: login, project }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
    return data.data;
  }

  async enroll(login: string, project: string, line: string, name: string): Promise<Enrollment> {
    const data = z.object({ scope: scopeSchema, state: z.literal('standby'), credentials: credentialsSchema }).safeParse(
      await this.request('POST', '/api/v1/connectors', { token: login, project,
        body: { action: 'enroll', line_id: line, name, environment: 'production', session_mode: 'byor' } }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
    return { scope: data.data.scope, credentials: data.data.credentials };
  }

  async activate(login: string, project: string, binding: string, expected: string | null, generation: number): Promise<void> {
    await this.request('POST', '/api/v1/connectors', { token: login, project,
      body: { action: 'activate', binding_id: binding, expected_binding_id: expected, assignment_generation: generation } });
  }

  async drain(login: string, project: string, binding: string): Promise<void> {
    await this.request('POST', '/api/v1/connectors', { token: login, project, body: { action: 'drain', binding_id: binding } });
  }

  async revoke(login: string, project: string, binding: string): Promise<void> {
    await this.request('POST', '/api/v1/connectors', { token: login, project, body: { action: 'revoke', binding_id: binding } });
  }

  /** Whether the line reported bridge_ready for a call: then FaceTime can carry audio, and the agent greets. */
  async callReadiness(token: string, project: string, line: string, call: string): Promise<CallReadiness> {
    const result = z.object({ id: uuid, project_id: uuid, line_id: uuid, status: z.string(),
      facetime_call_events: z.array(z.object({ event_type: z.string(), source: z.string() })) })
      .safeParse(await this.request('GET', `/api/v1/calls/${encodeURIComponent(call)}`, { token, project }));
    if (!result.success || result.data.id !== call || result.data.project_id !== project || result.data.line_id !== line) {
      throw new ChertError('invalid', 200, 'response_invalid');
    }
    if (['ended', 'failed', 'rejected'].includes(result.data.status)) return 'terminal';
    return result.data.status === 'active' && result.data.facetime_call_events.some(e => e.event_type === 'bridge_ready' && e.source === 'worker')
      ? 'ready' : 'waiting';
  }

  /**
   * Gives a project without a usable line a Shared trial line, and starts the phone verification for it. The same key
   * returns the same session, so a retry after a lost answer is safe.
   */
  async startOnboarding(login: string, project: string, idempotencyKey: string): Promise<Onboarding> {
    return this.onboarding(await this.request('POST', '/api/v1/onboarding', { token: login, project, body: {}, idempotencyKey }));
  }

  async getOnboarding(login: string, project: string, id: string): Promise<Onboarding> {
    return this.onboarding(await this.request('GET', `/api/v1/onboarding/${encodeURIComponent(id)}`, { token: login, project }));
  }

  private onboarding(data: unknown): Onboarding {
    const parsed = onboardingSchema.safeParse(data);
    if (!parsed.success) throw new ChertError('invalid', 200, 'response_invalid');
    // The verification page must be Chert's own.
    if (new URL(parsed.data.verification_url).origin !== new URL(this.origin).origin) throw new ChertError('invalid', 200, 'onboarding_origin_mismatch');
    return {
      id: parsed.data.id, status: parsed.data.status, expiresAt: parsed.data.expires_at, verificationUrl: parsed.data.verification_url,
      lineId: parsed.data.line?.id ?? null, receivingNumber: parsed.data.line?.receiving_number ?? null,
    };
  }

  // Project API key (ftk_): Shared and trial messages.

  /** The newest 50 one-to-one messages of the project, newest first. There is no cursor. */
  async listSharedMessages(apiKey: string, project: string): Promise<SharedMessage[]> {
    const data = await this.request('GET', '/api/v1/shared-messages', { token: apiKey, project });
    const items = Array.isArray(data) ? data : (data as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new ChertError('invalid', 200, 'response_invalid');
    // One unreadable item costs only that item.
    return items.flatMap(item => {
      const parsed = sharedMessageSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
  }

  /**
   * Sends a text to a verified phone. The idempotency key makes a repeat of the same send a no-op on Chert's side, so a
   * lost answer is retried with the same key, never a new one.
   */
  async sendSharedMessage(apiKey: string, project: string, input: { lineId: string; recipient: string; text: string }, idempotencyKey: string): Promise<{ id: string; state: string }> {
    const data = z.object({ id: z.string().min(1), state: z.string() }).safeParse(await this.request('POST', '/api/v1/shared-messages', {
      token: apiKey, project, idempotencyKey,
      body: { line_id: input.lineId, recipient: input.recipient, text: input.text.slice(0, CHERT_MAX_TEXT) },
    }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
    return data.data;
  }

  /** Capabilities are checked for the current assignment; no additional credential or chat mapping is needed. */
  async sharedMessageCapabilities(token: string, project: string, input: SharedMessageTarget, signal?: AbortSignal): Promise<SharedMessageCapabilities> {
    const data = z.object({ typing: z.boolean(), reactions: z.boolean(), reason: z.string().max(200).optional() }).safeParse(
      await this.request('POST', '/api/v1/shared-messages/capabilities', {
        token, project, signal, body: { line_id: input.lineId, recipient: input.recipient },
      }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
    return data.data;
  }

  /** The sequence orders one answer's transient updates; a stop permanently ends that typing id on Chert. */
  async setSharedTyping(token: string, project: string, input: SharedMessageTarget & {
    state: 'typing' | 'stopped'; typingId: string; sequence: number;
  }, signal?: AbortSignal): Promise<void> {
    const data = z.object({ status: z.literal('accepted'), state: z.literal(input.state), typing_id: z.literal(input.typingId), sequence: z.literal(input.sequence) }).safeParse(
      await this.request('POST', '/api/v1/shared-messages/typing', {
        token, project, signal, body: { line_id: input.lineId, recipient: input.recipient, state: input.state, typing_id: input.typingId, sequence: input.sequence },
      }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
  }

  /** Explicit add/remove only. A caller retries an uncertain result with this same idempotency key. */
  async reactToSharedMessage(token: string, project: string, input: SharedMessageTarget & {
    messageId: string; reaction: StandardReaction; action: 'add' | 'remove'; partIndex?: number;
  }, idempotencyKey: string): Promise<void> {
    if (!uuid.safeParse(input.messageId).success) throw new ChertError('invalid', undefined, 'message_id_invalid');
    const part = input.partIndex ?? 0;
    const data = z.object({ status: z.literal('accepted'), message_id: z.literal(input.messageId), reaction: z.literal(input.reaction), action: z.literal(input.action), part_index: z.literal(part) }).safeParse(
      await this.request('POST', `/api/v1/shared-messages/${encodeURIComponent(input.messageId)}/reactions`, {
        token, project, idempotencyKey,
        body: { line_id: input.lineId, recipient: input.recipient, reaction: input.reaction, action: input.action, part_index: part },
      }));
    if (!data.success) throw new ChertError('invalid', 200, 'response_invalid');
  }

  private async request(method: 'GET' | 'POST', path: string, options: { token?: string; project?: string; body?: unknown; idempotencyKey?: string; signal?: AbortSignal }): Promise<unknown> {
    if(options.token?.startsWith('fna_')) {
      options={token:options.token,signal:options.signal,body:{method,path:new URL(path,this.origin).pathname,...(options.body!==undefined?{body:options.body}:{}),...(options.idempotencyKey?{idempotency_key:options.idempotencyKey}:{})}};
      method='POST';path='/api/v1/nomi/request';
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if(path.startsWith('/api/v1/nomi/')&&this.nomiClientSecret)headers['x-chert-nomi-client']=this.nomiClientSecret;
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.project) headers['x-chert-project-id'] = options.project;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.origin), {
        method, headers, redirect: 'error', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      throw new ChertError('network', undefined, undefined);
    }
    if (!response.ok) throw await this.refusal(response);
    return (await this.json(response) as { data?: unknown } | null)?.data;
  }

  private async json(response: Response): Promise<unknown> {
    let text: string;
    try {
      text = await response.text();
    } catch {
      // The body was lost after Chert answered (a dropped connection or the timeout). Chert may have acted, so this is
      // ambiguous like any lost answer: a send is retried only with the same key.
      throw new ChertError('network', response.status, 'response_lost');
    }
    if (text.length > 1024 * 1024) throw new ChertError('invalid', response.status, 'response_too_large');
    try { return JSON.parse(text); } catch { throw new ChertError('invalid', response.status, 'response_invalid'); }
  }

  private async refusal(response: Response): Promise<ChertError> {
    let code: string | undefined;
    try {
      const body = JSON.parse((await response.text()).slice(0, 65_536)) as { error?: { code?: unknown } };
      if (typeof body.error?.code === 'string' && /^[a-z0-9_]{1,80}$/.test(body.error.code)) code = body.error.code;
    } catch { /* no readable body */ }
    const status = response.status;
    const kind: ChertErrorKind = status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 404 || status === 405 ? 'not_found'
      : status === 409 ? 'conflict' : status === 429 ? 'rate_limited' : status >= 500 ? 'server' : 'invalid';
    return new ChertError(kind, status, code, retryAfterMs(response.headers.get('retry-after')));
  }
}

/** The longest wait a Retry-After may ask for; a larger value is taken as this. */
export const MAX_RETRY_AFTER_MS = 10 * 60_000;

/** A Retry-After header (seconds, or an HTTP date) as milliseconds from `now`; undefined when absent, past or unreadable. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - now;
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/** The last four digits of a phone, or of a masked recipient such as `•••1234`. */
export function last4(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/** A phone number in E.164 form, or null. Accepts common punctuation; a number without a country code is refused. */
export function normalizePhone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith('+')) return null;
  const digits = trimmed.slice(1).replace(/[\s().-]/g, '');
  return /^[1-9][0-9]{7,14}$/.test(digits) ? `+${digits}` : null;
}
