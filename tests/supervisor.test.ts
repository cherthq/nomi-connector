import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageLoop } from '../src/core/messages.js';
import { silentLogger } from '../src/log.js';
import { MemoryStore } from '../src/store/memory.js';
import { Supervisor } from '../src/supervisor.js';

interface FakeLoop { started: number[]; stopped: number; polled: number }

function supervised(store: MemoryStore) {
  const loops = new Map<string, FakeLoop>();
  const supervisor = new Supervisor({
    store, log: silentLogger, pollIntervalMs: 2_000, reconcileMs: 60_000,
    messageLoop: binding => {
      const fake: FakeLoop = { started: [], stopped: 0, polled: 0 };
      loops.set(binding.id, fake);
      return {
        start(ms: number) { fake.started.push(ms); },
        stop() { fake.stopped += 1; },
        async pollOnce() { fake.polled += 1; },
      } as unknown as MessageLoop;
    },
    lineHolder: () => undefined,
  });
  return { supervisor, loops };
}

describe('supervisor', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('starts one loop at the configured interval for each binding in setup or ready, and stops it when the binding leaves', async () => {
    const store = new MemoryStore();
    const setup = await store.createBinding();
    const ready = await store.updateBinding((await store.createBinding()).id, { state: 'ready' });
    const waiting = await store.updateBinding((await store.createBinding()).id, { state: 'needs_attention' });
    const { supervisor, loops } = supervised(store);
    await supervisor.start();
    expect(loops.get(setup.id)).toMatchObject({ started: [2_000], stopped: 0 });
    expect(loops.get(ready.id)).toMatchObject({ started: [2_000], stopped: 0 });
    expect(loops.has(waiting.id)).toBe(false);
    await supervisor.reconcile();
    expect(loops.get(ready.id)!.started).toEqual([2_000]);
    await store.updateBinding(ready.id, { state: 'disconnected' });
    await supervisor.reconcile();
    expect(loops.get(ready.id)!.stopped).toBe(1);
    await supervisor.stop();
    expect(loops.get(setup.id)!.stopped).toBe(1);
  });

  it('leaves the read cadence to each loop instead of polling every loop on one shared timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const store = new MemoryStore();
    const ready = await store.updateBinding((await store.createBinding()).id, { state: 'ready' });
    const { supervisor, loops } = supervised(store);
    await supervisor.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(loops.get(ready.id)!.polled).toBe(0);
    await supervisor.stop();
  });
});
