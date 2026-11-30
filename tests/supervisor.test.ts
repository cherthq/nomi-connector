import { afterEach, describe, expect, it, vi } from 'vitest';
import { Companions } from '../src/core/companion.js';
import type { MessageLoop } from '../src/core/messages.js';
import { silentLogger } from '../src/log.js';
import { MemoryStore } from '../src/store/memory.js';
import { Supervisor, type Holder } from '../src/supervisor.js';

interface FakeLoop { started: number[]; stopped: number; polled: number }

const PROJECT = '11111111-1111-4111-8111-111111111111';
const LINE = '22222222-2222-4222-8222-222222222222';

/** A setup that can pair: a project, a line, a Chert API key and a pairing code issued for a phone. */
async function pairable(store: MemoryStore) {
  const binding = await store.createBinding();
  await store.setSecret(binding.id, 'chert_api_key', 'v1.sealed');
  return store.updateBinding(binding.id, { chertProjectId: PROJECT, chertLineId: LINE, ownerLast4: '0100' });
}

function supervised(store: MemoryStore, extra: { companions?: Companions; lineHolder?: () => Holder | undefined } = {}) {
  const loops = new Map<string, FakeLoop>();
  const supervisor = new Supervisor({
    store, log: silentLogger, pollIntervalMs: 2_000, reconcileMs: 60_000, companions: extra.companions,
    messageLoop: binding => {
      const fake: FakeLoop = { started: [], stopped: 0, polled: 0 };
      loops.set(binding.id, fake);
      return {
        start(ms: number) { fake.started.push(ms); },
        stop() { fake.stopped += 1; },
        async pollOnce() { fake.polled += 1; },
      } as unknown as MessageLoop;
    },
    lineHolder: extra.lineHolder ?? (() => undefined),
  });
  return { supervisor, loops };
}

describe('supervisor', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('starts one loop at the configured interval for each binding in setup or ready, and stops it when the binding leaves', async () => {
    const store = new MemoryStore();
    const setup = await pairable(store);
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

  it('starts no loop for a setup that cannot pair yet, and starts one once a pairing code was issued', async () => {
    const store = new MemoryStore();
    const bare = await store.createBinding();
    const approved = await store.updateBinding((await store.createBinding()).id, { chertProjectId: PROJECT, chertLineId: LINE });
    const keyed = await store.createBinding();
    await store.setSecret(keyed.id, 'chert_api_key', 'v1.sealed');
    await store.updateBinding(keyed.id, { chertProjectId: PROJECT, chertLineId: LINE });
    const noKey = await store.updateBinding((await store.createBinding()).id, { chertProjectId: PROJECT, chertLineId: LINE, ownerLast4: '0100' });
    const { supervisor, loops } = supervised(store);
    await supervisor.start();
    for (const binding of [bare, approved, keyed, noKey]) expect(loops.has(binding.id)).toBe(false);
    expect(supervisor.counts().loops).toBe(0);

    await store.updateBinding(keyed.id, { ownerLast4: '0100' });
    await supervisor.reconcile();
    expect(loops.get(keyed.id)).toMatchObject({ started: [2_000], stopped: 0 });
    expect(supervisor.counts().loops).toBe(1);
    await supervisor.stop();
  });

  it('releases the companion of a binding it stops tracking, once no call holds it', async () => {
    const store = new MemoryStore();
    const companions = new Companions();
    const idle = await store.updateBinding((await store.createBinding()).id, { state: 'ready' });
    const calling = await store.updateBinding((await store.createBinding()).id, { state: 'ready' });
    const { supervisor } = supervised(store, { companions });
    await supervisor.start();
    const idleCompanion = companions.get(idle.id);
    const callingCompanion = companions.get(calling.id);
    expect(callingCompanion.beginCall('call-1')).toBe(true);

    for (const binding of [idle, calling]) await store.updateBinding(binding.id, { state: 'disconnected' });
    await supervisor.reconcile();
    expect(companions.get(idle.id)).not.toBe(idleCompanion);
    expect(companions.get(calling.id)).toBe(callingCompanion);

    callingCompanion.endCall('call-1');
    await supervisor.reconcile();
    expect(companions.get(calling.id)).not.toBe(callingCompanion);
    await supervisor.stop();
  });
});
