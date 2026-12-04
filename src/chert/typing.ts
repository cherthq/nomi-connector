import { z } from 'zod';

/** Stored sealed per binding. Scope prevents an old chat mapping following a changed phone or line. */
export const typingSettingsSchema = z.object({
  projectId: z.string().uuid(), lineId: z.string().uuid(), ownerPhone: z.string().regex(/^\+[1-9]\d{6,14}$/),
  chatId: z.string().uuid(), signingSecret: z.string().min(1).max(4096), tenantSlug: z.string().min(1).max(200).optional(),
}).strict();
export type TypingSettings = z.infer<typeof typingSettingsSchema>;

/** Chert's existing messaging API uses a tenant signing secret and a root JSON response. */
export class ChertTyping {
  constructor(readonly origin = 'https://console.chert.dev', private readonly fetchImpl: typeof fetch = fetch) {
    const url = new URL(origin);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('typing_origin_invalid');
  }

  async set(settings: Pick<TypingSettings, 'chatId' | 'signingSecret' | 'tenantSlug'>, state: 'typing' | 'stopped'): Promise<void> {
    const headers: Record<string, string> = { authorization: `Bearer ${settings.signingSecret}`, 'content-type': 'application/json', accept: 'application/json' };
    if (settings.tenantSlug) headers['x-chert-tenant'] = settings.tenantSlug;
    let response: Response;
    let body: unknown;
    try {
      response = await this.fetchImpl(new URL(`/api/v1/chats/${encodeURIComponent(settings.chatId)}/typing`, this.origin), {
        method: 'POST', headers, body: JSON.stringify({ state }), redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error('typing_refused');
      body = await response.json();
    } catch (error) {
      // Never surface an upstream body, URL, chat ID or credential through an error.
      throw new Error(error instanceof Error && error.message === 'typing_refused' ? 'typing_refused' : 'typing_unconfirmed');
    }
    const parsed = z.object({ chat_id: z.literal(settings.chatId), state: z.literal(state), status: z.literal('sent').optional() }).safeParse(body);
    if (!parsed.success) throw new Error('typing_unconfirmed');
  }
}
