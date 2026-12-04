import { afterEach, expect, it, vi } from 'vitest';
import { TypingIndicator } from '../src/core/typing.js';
import { ChertTyping } from '../src/chert/typing.js';
afterEach(() => vi.useRealTimers());
it('starts, refreshes while waiting, stops once, and never refreshes after completion', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (_state: 'typing' | 'stopped') => {});
  const indicator = new TypingIndicator(send, vi.fn());
  await vi.advanceTimersByTimeAsync(12_000);
  expect(send.mock.calls.map(c => c[0])).toEqual(['typing', 'typing', 'typing']);
  await Promise.all([indicator.stop(), indicator.stop()]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(send.mock.calls.map(c => c[0])).toEqual(['typing', 'typing', 'typing', 'stopped']);
});
it('orders stop after an in-flight start and never overlaps requests', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const send = vi.fn(async (state: 'typing' | 'stopped') => { if (state === 'typing') await new Promise<void>(r => { release = r; }); });
  const indicator = new TypingIndicator(send, vi.fn());
  await vi.advanceTimersByTimeAsync(20_000);
  expect(send).toHaveBeenCalledTimes(1);
  const stopped = indicator.stop();
  release(); await stopped;
  expect(send.mock.calls.map(c => c[0])).toEqual(['typing', 'stopped']);
});
it('contains failures without retrying an uncertain start, and still attempts cleanup', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => { throw new Error('unconfirmed'); });
  const failed = vi.fn();
  const indicator = new TypingIndicator(send, failed);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(send).toHaveBeenCalledTimes(1);
  await indicator.stop();
  expect(send).toHaveBeenCalledTimes(2);
  expect(failed).toHaveBeenCalledTimes(2);
});
it('expires even if the request it accompanies never settles', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (_state: 'typing' | 'stopped') => {});
  new TypingIndicator(send, vi.fn());
  await vi.advanceTimersByTimeAsync(120_000);
  const count = send.mock.calls.length;
  expect(send.mock.calls.at(-1)?.[0]).toBe('stopped');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(send).toHaveBeenCalledTimes(count);
});
it('uses the documented chat route, messaging credential, and root response', async () => {
  const chatId = '11111111-1111-4111-8111-111111111111';
  const input = { chatId, signingSecret: 'messaging-secret', tenantSlug: 'workspace' };
  const send = vi.fn(async () => Response.json({ chat_id: chatId, state: 'typing' }));
  const client = new ChertTyping('https://console.chert.dev', send as typeof fetch);
  await client.set(input, 'typing');
  const [url, init] = (send.mock.calls as unknown as [URL, RequestInit][])[0]!;
  expect(url.pathname).toBe(`/api/v1/chats/${chatId}/typing`);
  expect(init.headers).toMatchObject({ authorization: 'Bearer messaging-secret', 'x-chert-tenant': 'workspace' });
  expect(init.headers).not.toHaveProperty('x-chert-project-id');
  expect(init.redirect).toBe('error');
  expect(JSON.parse(String(init.body))).toEqual({ state: 'typing' });
  send.mockResolvedValueOnce(Response.json({ status: 'sent', chat_id: chatId, state: 'stopped' }));
  await client.set(input, 'stopped');
  for (const body of [{ data: { chat_id: chatId, state: 'typing' } }, { chat_id: 'another', state: 'typing' }, { chat_id: chatId, state: 'stopped' }]) {
    send.mockResolvedValueOnce(Response.json(body));
    await expect(client.set(input, 'typing')).rejects.toThrow('typing_unconfirmed');
  }
  send.mockResolvedValueOnce(Response.json({ error: { code: 2001, message: 'sensitive upstream detail' } }, { status: 404 }));
  await expect(client.set(input, 'typing')).rejects.toThrow('typing_refused');
});
