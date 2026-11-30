import { describe, expect, it } from 'vitest';
import { NomiClient, NomiError } from '../src/nomi/client.js';

const KEY = '0f6c8a52-6a2b-4c55-9d3e-2b1f7c9a4e11';
const NOMI = '7d3b1c4e-9a2f-4b6d-8e1c-5f0a2b3c4d5e';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function client(handler: Handler, options: Partial<ConstructorParameters<typeof NomiClient>[0]> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fake = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  }) as typeof fetch;
  return { nomi: new NomiClient({ apiKey: KEY, fetch: fake, ...options }), calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const failure = (status: number, type: string) => json(status, { error: { type } });

describe('Nomi client', () => {
  it('sends the raw key as the Authorization header, with no Bearer prefix', async () => {
    const { nomi, calls } = client(() => json(200, { nomis: [] }));
    await nomi.listNomis();
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(KEY);
    expect(calls[0]!.url).toBe('https://api.nomi.ai/v1/nomis');
  });

  it('refuses a key that is not a UUID before any request', () => {
    expect(() => new NomiClient({ apiKey: 'not-a-key' })).toThrow(NomiError);
  });

  it('lists Nomis and drops malformed entries', async () => {
    const { nomi } = client(() => json(200, { nomis: [
      { uuid: NOMI, name: 'Mia', gender: 'Female', relationshipType: 'Friend', created: '2026-01-01T00:00:00Z' },
      { uuid: 'bad', name: 'Broken' },
    ] }));
    expect(await nomi.listNomis()).toEqual([{ uuid: NOMI, name: 'Mia', gender: 'Female', relationshipType: 'Friend', created: '2026-01-01T00:00:00Z' }]);
  });

  it('returns the reply of a chat turn', async () => {
    const { nomi, calls } = client(() => json(200, {
      sentMessage: { uuid: 's1', text: 'hi', sent: '2026-11-30T10:00:00Z' },
      replyMessage: { uuid: 'r1', text: 'Hey you!', sent: '2026-11-30T10:00:06Z' },
    }));
    const result = await nomi.chat(NOMI, '  hi  ');
    expect(result.replyMessage.text).toBe('Hey you!');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ messageText: 'hi' });
    expect(calls[0]!.url).toBe(`https://api.nomi.ai/v1/nomis/${NOMI}/chat`);
  });

  it.each([
    ['NomiStillResponding', 400, 'busy', true],
    ['NomiNotReady', 400, 'busy', true],
    ['OngoingVoiceCallDetected', 400, 'busy', true],
    ['TooManyRequests', 429, 'rate_limited', true],
    ['LimitExceeded', 400, 'quota_exhausted', false],
    ['MessageLengthLimitExceeded', 400, 'too_long', false],
    ['NoReply', 400, 'no_reply', false],
    ['NomiNotFound', 404, 'not_found', false],
    ['Unauthorized', 401, 'unauthorized', false],
    ['InvalidAPIKey', 400, 'unauthorized', false],
    ['InvalidBody', 400, 'rejected', false],
  ])('maps %s to %s', async (type, status, kind, safe) => {
    const { nomi } = client(() => failure(status, type));
    const error = await nomi.chat(NOMI, 'hello').catch(e => e) as NomiError;
    expect(error).toBeInstanceOf(NomiError);
    expect(error.kind).toBe(kind);
    expect(error.safeToRetry).toBe(safe);
  });

  it('treats a lost answer, a server error or an unreadable body of a chat as uncertain, never as safe to retry', async () => {
    for (const handler of [
      (): Response => { throw new TypeError('socket hang up'); },
      () => new Response('<html>bad gateway</html>', { status: 502 }),
      () => new Response('not json', { status: 200 }),
      () => json(200, { replyMessage: {} }),
    ] as Handler[]) {
      const { nomi } = client(handler);
      const error = await nomi.chat(NOMI, 'hello').catch(e => e) as NomiError;
      expect(error.kind).toBe('uncertain');
      expect(error.safeToRetry).toBe(false);
    }
  });

  it('times out a chat that never answers, as uncertain', async () => {
    const { nomi } = client((_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }), { chatTimeoutMs: 50 });
    const error = await nomi.chat(NOMI, 'hello').catch(e => e) as NomiError;
    expect(error.kind).toBe('uncertain');
  });

  it('refuses an empty or over-long message before sending it', async () => {
    const { nomi, calls } = client(() => json(200, {}));
    await expect(nomi.chat(NOMI, '   ')).rejects.toMatchObject({ kind: 'rejected' });
    await expect(nomi.chat(NOMI, 'x'.repeat(801))).rejects.toMatchObject({ kind: 'too_long' });
    expect(calls).toHaveLength(0);
  });

  it('returns undefined for a missing avatar and bytes for a present one', async () => {
    const missing = client(() => failure(404, 'NotFound'));
    expect(await missing.nomi.avatar(NOMI)).toBeUndefined();
    const present = client(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/webp' } }));
    expect(await present.nomi.avatar(NOMI)).toEqual({ contentType: 'image/webp', bytes: Buffer.from([1, 2, 3]) });
  });
});
