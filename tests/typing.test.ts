import { afterEach, expect, it, vi } from 'vitest';
import { TypingIndicator } from '../src/core/typing.js';
import { ChertControl } from '../src/chert/control.js';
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
it('uses the Shared typing route with exact acknowledgement and refuses success-shaped failures', async () => {
  const input = { lineId: 'line', recipient: '+15550001111', state: 'typing' as const };
  const send = vi.fn(async () => Response.json({ data: { line_id: 'line', state: 'typing', applied: true } }));
  const client = new ChertControl('https://chert.example', send as typeof fetch);
  await client.setSharedTyping('key', 'project', input);
  const [url, init] = (send.mock.calls as unknown as [URL, RequestInit][])[0]!;
  expect(url.pathname).toBe('/api/v1/shared-messages/typing');
  expect(init.headers).toMatchObject({ authorization: 'Bearer key', 'x-chert-project-id': 'project' });
  expect(JSON.parse(String(init.body))).toEqual({ line_id: 'line', recipient: input.recipient, state: 'typing' });
  send.mockResolvedValueOnce(Response.json({ data: { line_id: 'another', state: 'typing', applied: true } }));
  await expect(client.setSharedTyping('key', 'project', input)).rejects.toThrow();
});
