import { z } from 'zod';

/**
 * The Nomi API (https://api.nomi.ai/docs/): list a person's Nomis, read one, fetch its avatar, and send a message to its
 * main chat. The chat call is synchronous: the reply comes back in the same response, and Nomi waits up to 30 seconds
 * for it before answering NoReply.
 *
 * A chat request is not idempotent. Once the request may have reached Nomi, a lost answer is reported as `uncertain`
 * and never retried here: retrying could add a second message to the companion's chat.
 */

export const nomiSchema = z.object({
  uuid: z.string().uuid(),
  name: z.string().min(1).max(200),
  gender: z.string().max(40).optional(),
  relationshipType: z.string().max(40).optional(),
  created: z.string().max(64).optional(),
});
export type Nomi = z.infer<typeof nomiSchema>;

const messageSchema = z.object({ uuid: z.string().max(100), text: z.string(), sent: z.string().max(64) });
const chatSchema = z.object({ sentMessage: messageSchema, replyMessage: messageSchema });
export type ChatResult = z.infer<typeof chatSchema>;

/**
 * What went wrong, in terms the connector acts on.
 * - `unauthorized`: the key is wrong, revoked or malformed. Ask the person to reconnect Nomi.
 * - `not_found`: the chosen Nomi is gone from the account.
 * - `busy`: Nomi refused this message because it is still answering another one, is not ready, or is on a voice call in
 *   the Nomi app. The message was not taken: it is safe to send again later.
 * - `rate_limited`: too many requests. Not taken: send again after a pause.
 * - `quota_exhausted`: the account's daily message limit. Not taken.
 * - `too_long`: over the account's message length limit. Not taken.
 * - `no_reply`: Nomi took the message but gave no reply within its own wait. The message is in the chat.
 * - `uncertain`: the request may have reached Nomi and its answer was lost (timeout, dropped connection, server error,
 *   unreadable answer). Never resend.
 * - `rejected`: any other refusal before Nomi took the message.
 */
export type NomiErrorKind =
  | 'unauthorized' | 'not_found' | 'busy' | 'rate_limited' | 'quota_exhausted' | 'too_long' | 'no_reply' | 'uncertain' | 'rejected';

export class NomiError extends Error {
  constructor(readonly kind: NomiErrorKind, readonly type: string | undefined, readonly status: number | undefined) {
    super(`nomi ${kind}${type ? ` (${type})` : ''}`);
    this.name = 'NomiError';
  }
  /** True when the message certainly did not enter the companion's chat, so sending it again later is safe. */
  get safeToRetry(): boolean {
    return this.kind === 'busy' || this.kind === 'rate_limited';
  }
}

const TYPE_KIND: Record<string, NomiErrorKind> = {
  Unauthorized: 'unauthorized',
  InvalidAPIKey: 'unauthorized',
  NomiNotFound: 'not_found',
  NomiStillResponding: 'busy',
  NomiNotReady: 'busy',
  OngoingVoiceCallDetected: 'busy',
  TooManyRequests: 'rate_limited',
  LimitExceeded: 'quota_exhausted',
  MessageLengthLimitExceeded: 'too_long',
  NoReply: 'no_reply',
};

/** The longest message a subscribed account may send; free accounts are limited to 400 characters. */
export const NOMI_MAX_MESSAGE = 800;

export interface NomiClientOptions {
  apiKey: string;
  origin?: string;
  fetch?: typeof fetch;
  /** Wait for a chat answer. Longer than Nomi's own 30-second wait, so its NoReply arrives before our timeout. */
  chatTimeoutMs?: number;
  readTimeoutMs?: number;
}

export class NomiClient {
  private readonly origin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly chatTimeoutMs: number;
  private readonly readTimeoutMs: number;

  constructor(private readonly options: NomiClientOptions) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.apiKey.trim())) {
      throw new NomiError('unauthorized', 'InvalidAPIKey', undefined);
    }
    this.origin = (options.origin ?? 'https://api.nomi.ai').replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.chatTimeoutMs = options.chatTimeoutMs ?? 45_000;
    this.readTimeoutMs = options.readTimeoutMs ?? 10_000;
  }

  async listNomis(): Promise<Nomi[]> {
    const body = await this.read('/v1/nomis');
    const parsed = z.object({ nomis: z.array(z.unknown()) }).safeParse(body);
    if (!parsed.success) throw new NomiError('rejected', 'InvalidResponse', 200);
    // One malformed entry costs only that entry.
    return parsed.data.nomis.flatMap(item => {
      const nomi = nomiSchema.safeParse(item);
      return nomi.success ? [nomi.data] : [];
    });
  }

  async getNomi(id: string): Promise<Nomi> {
    const parsed = nomiSchema.safeParse(await this.read(`/v1/nomis/${encodeURIComponent(id)}`));
    if (!parsed.success) throw new NomiError('rejected', 'InvalidResponse', 200);
    return parsed.data;
  }

  /** The Nomi's avatar as WebP bytes, or undefined when it has none. At most 2 MiB. */
  async avatar(id: string): Promise<{ contentType: string; bytes: Buffer } | undefined> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}/v1/nomis/${encodeURIComponent(id)}/avatar`, {
        headers: this.headers(), redirect: 'error', signal: AbortSignal.timeout(this.readTimeoutMs),
      });
    } catch {
      throw new NomiError('rejected', 'Unreachable', undefined);
    }
    if (response.status === 404) { await response.body?.cancel(); return undefined; }
    if (!response.ok) throw await this.failure(response, false);
    const contentType = response.headers.get('content-type') ?? 'image/webp';
    if (!/^image\/(webp|png|jpeg)$/.test(contentType.split(';')[0]!.trim())) { await response.body?.cancel(); return undefined; }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 2 * 1024 * 1024) return undefined;
    return { contentType: contentType.split(';')[0]!.trim(), bytes };
  }

  /** Sends one message to the Nomi's main chat and returns its reply. See NomiErrorKind for every failure. */
  async chat(id: string, text: string, signal?: AbortSignal): Promise<ChatResult> {
    const messageText = text.trim();
    if (!messageText) throw new NomiError('rejected', 'EmptyMessage', undefined);
    if ([...messageText].length > NOMI_MAX_MESSAGE) throw new NomiError('too_long', 'MessageLengthLimitExceeded', undefined);
    const timeout = AbortSignal.timeout(this.chatTimeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}/v1/nomis/${encodeURIComponent(id)}/chat`, {
        method: 'POST',
        headers: { ...this.headers(), 'content-type': 'application/json' },
        body: JSON.stringify({ messageText }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      // The request may have been written before the failure: Nomi may hold the message.
      throw new NomiError('uncertain', 'NoAnswer', undefined);
    }
    if (!response.ok) throw await this.failure(response, true);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new NomiError('uncertain', 'UnreadableAnswer', response.status);
    }
    const parsed = chatSchema.safeParse(body);
    if (!parsed.success) throw new NomiError('uncertain', 'InvalidResponse', response.status);
    return parsed.data;
  }

  private headers(): Record<string, string> {
    return { authorization: this.options.apiKey.trim(), accept: 'application/json' };
  }

  private async read(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}${path}`, {
        headers: this.headers(), redirect: 'error', signal: AbortSignal.timeout(this.readTimeoutMs),
      });
    } catch {
      throw new NomiError('rejected', 'Unreachable', undefined);
    }
    if (!response.ok) throw await this.failure(response, false);
    try {
      return await response.json();
    } catch {
      throw new NomiError('rejected', 'InvalidResponse', response.status);
    }
  }

  /** Maps a refusal to a kind. For a chat request, any answer we cannot place is uncertain, never a safe retry. */
  private async failure(response: Response, chat: boolean): Promise<NomiError> {
    let type: string | undefined;
    try {
      const text = await response.text();
      const parsed = z.object({ error: z.object({ type: z.string().max(100) }) }).safeParse(JSON.parse(text.slice(0, 16_384)));
      if (parsed.success) type = parsed.data.error.type;
    } catch { /* no readable body */ }
    const status = response.status;
    if (type && TYPE_KIND[type]) return new NomiError(TYPE_KIND[type]!, type, status);
    if (status === 401 || status === 403) return new NomiError('unauthorized', type, status);
    if (status === 429) return new NomiError('rate_limited', type, status);
    if (status === 404 && !chat) return new NomiError('not_found', type, status);
    if (status >= 500 || status === 408) return new NomiError(chat ? 'uncertain' : 'rejected', type, status);
    return new NomiError('rejected', type, status);
  }
}
