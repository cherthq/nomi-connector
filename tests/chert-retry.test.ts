import { describe, expect, it } from 'vitest';
import { ChertControl, ChertError, retryAfterMs } from '../src/chert/control.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';

describe('Chert Retry-After', () => {
  it('reads seconds or an HTTP date, caps a long wait at ten minutes, and ignores anything else', () => {
    const now = Date.parse('2026-11-30T10:00:00Z');
    expect(retryAfterMs('7', now)).toBe(7_000);
    expect(retryAfterMs(' 30 ', now)).toBe(30_000);
    expect(retryAfterMs('Mon, 30 Nov 2026 10:00:45 GMT', now)).toBe(45_000);
    expect(retryAfterMs('86400', now)).toBe(600_000);
    for (const value of [null, '', '0', '-5', 'soon', 'Mon, 30 Nov 2026 09:59:00 GMT']) expect(retryAfterMs(value, now)).toBeUndefined();
  });

  it('keeps Chert\'s Retry-After on a refusal', async () => {
    const refusing = (status: number, headers: Record<string, string>) => new ChertControl('https://app.trychert.com',
      (async () => new Response(JSON.stringify({ error: { code: 'slow_down' } }), { status, headers })) as typeof fetch);
    const limited = await refusing(429, { 'retry-after': '7' }).listSharedMessages('ftk', PROJECT).catch(e => e) as ChertError;
    expect(limited).toMatchObject({ kind: 'rate_limited', code: 'slow_down', retryAfterMs: 7_000 });
    const failing = await refusing(503, {}).listSharedMessages('ftk', PROJECT).catch(e => e) as ChertError;
    expect(failing).toMatchObject({ kind: 'server', retryAfterMs: undefined });
  });
});
