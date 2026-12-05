import { afterEach, describe, expect, it, vi } from 'vitest';
import { TypingSession, TYPING_LIFETIME_MS, TYPING_REFRESH_MS, TYPING_REQUEST_MS } from '../src/core/typing.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe('bounded typing lifecycle', () => {
  it('starts immediately, refreshes while active, and stops once', async () => {
    vi.useFakeTimers();
    const states: boolean[] = [];
    const typing = new TypingSession(async on => { states.push(on); }, () => {});
    typing.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([true]);
    await vi.advanceTimersByTimeAsync(TYPING_REFRESH_MS);
    expect(states).toEqual([true, true]);
    await Promise.all([typing.stop(), typing.stop()]);
    await vi.advanceTimersByTimeAsync(TYPING_LIFETIME_MS);
    expect(states).toEqual([true, true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serializes an in-flight start before stop and never refreshes a stopped session', async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    const states: boolean[] = [];
    let startSignal: AbortSignal | undefined;
    const typing = new TypingSession(async (on, signal) => { states.push(on); if (on) { startSignal = signal; await pending.promise; } }, () => {});
    typing.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = typing.stop();
    expect(startSignal!.aborted).toBe(false);
    expect(states).toEqual([true]);
    pending.resolve();
    await stopped;
    await vi.advanceTimersByTimeAsync(TYPING_LIFETIME_MS);
    expect(states).toEqual([true, false]);
  });

  it('bounds even an uncooperative request and never revives on a late completion', async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    const states: boolean[] = [];
    const signals: AbortSignal[] = [];
    const failed = vi.fn();
    const typing = new TypingSession(async (on, signal) => {
      states.push(on); signals.push(signal); if (on) await pending.promise;
    }, failed);
    typing.start();
    await vi.advanceTimersByTimeAsync(TYPING_REQUEST_MS);
    await typing.stop();
    expect(signals[0]!.aborted).toBe(true);
    expect(states).toEqual([true, false]);
    expect(failed).toHaveBeenCalledTimes(1);
    pending.resolve();
    await vi.advanceTimersByTimeAsync(TYPING_LIFETIME_MS);
    expect(states).toEqual([true, false]);
  });

  it('stops refreshing on rejection without throwing, and still clears a possibly applied indicator', async () => {
    vi.useFakeTimers();
    const states: boolean[] = [];
    const failed = vi.fn();
    const typing = new TypingSession(async on => { states.push(on); if (on) throw new Error('unavailable'); }, failed);
    typing.start();
    await vi.advanceTimersByTimeAsync(TYPING_LIFETIME_MS);
    expect(states).toEqual([true, false]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends at its maximum lifetime even when reply preparation never ends', async () => {
    vi.useFakeTimers();
    const states: boolean[] = [];
    const typing = new TypingSession(async on => { states.push(on); }, () => {});
    typing.start();
    await vi.advanceTimersByTimeAsync(TYPING_LIFETIME_MS + TYPING_REFRESH_MS);
    expect(states.at(-1)).toBe(false);
    expect(states.filter(on => !on)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not cancel its final stop when cleanup is requested again', async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    let stopSignal: AbortSignal | undefined;
    const typing = new TypingSession(async (on, signal) => { if (!on) { stopSignal = signal; await pending.promise; } }, () => {});
    typing.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = typing.stop();
    await vi.advanceTimersByTimeAsync(0);
    const second = typing.stop();
    expect(stopSignal!.aborted).toBe(false);
    pending.resolve();
    await Promise.all([first, second]);
  });

  it('does nothing if stopped before starting', async () => {
    const send = vi.fn();
    const typing = new TypingSession(send, () => {});
    await typing.stop();
    typing.start();
    expect(send).not.toHaveBeenCalled();
  });
});
