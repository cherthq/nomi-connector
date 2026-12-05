import { afterEach, describe, expect, it, vi } from 'vitest';
import { Companions } from '../src/core/companion.js';
import { MessageLoop } from '../src/core/messages.js';
import { Supervisor } from '../src/supervisor.js';
import type { NomiClient } from '../src/nomi/client.js';
import { harness, ready } from './helpers/setup-fakes.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe('disconnect during supervisor cleanup', () => {
  it.each(['reconciliation', 'shutdown'] as const)('awaits typing before revocation during %s without delaying holder shutdown', async mode => {
    vi.useFakeTimers();
    let supervisor: Supervisor | undefined;
    const h = harness({ voice: true, hooks: { bindingChanged: id => supervisor?.bindingChanged(id) } });
    const session = await ready(h);
    const binding = (await h.store.getBinding(session.bindingId))!;
    const stopTyping = deferred<void>();
    const answer = deferred<string>();
    const oldRead = deferred<void>();
    const states: string[] = [];
    h.control.sharedMessageCapabilities = async () => ({ typing: true, reactions: false });
    h.control.setSharedTyping = async (_token, _project, input) => {
      states.push(input.state);
      if (input.state === 'stopped') await stopTyping.promise;
    };
    h.control.listSharedMessages = async () => [{ id: 'inbound', line_id: binding.chertLineId!, direction: 'inbound',
      masked_recipient: binding.ownerLast4!, text: 'hello', created_at: new Date(h.now().getTime() + 1).toISOString() }];
    const nomi = { chat: async () => ({ replyMessage: { text: await answer.promise } }) } as unknown as NomiClient;
    let loop!: MessageLoop;
    let holderStopped = false;
    supervisor = new Supervisor({ store: h.store, log: h.log, pollIntervalMs: 2_000,
      messageLoop: current => {
        loop = new MessageLoop({ store: h.store, secrets: h.secrets, control: h.control, companions: new Companions(), log: h.log,
          nomiFor: async () => ({ client: nomi, nomiId: current.nomiId!, nomiName: 'Companion' }), tryPair: async () => false,
          bindingChanged: id => { void supervisor!.bindingChanged(id); }, publicOrigin: h.config.publicOrigin,
          now: () => h.now().getTime(), random: () => 0.5 }, current);
        return loop;
      },
      lineHolder: () => ({ start: async () => {}, stop: async () => { holderStopped = true; } }),
    });
    await supervisor.start();
    const answering = loop.pollOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual(['typing']);

    const list = h.store.listBindings.bind(h.store);
    let holdNextRead = true;
    h.store.listBindings = async filters => {
      const rows = await list(filters);
      if (holdNextRead) { holdNextRead = false; await oldRead.promise; }
      return rows;
    };
    const reconciling = mode === 'reconciliation' ? supervisor.reconcile() : supervisor.stop();
    await vi.advanceTimersByTimeAsync(0);
    const disconnecting = h.setup.disconnect(binding.id);
    await vi.advanceTimersByTimeAsync(0);
    expect((await h.store.getBinding(binding.id))!.state).toBe('disconnected');
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke')).toHaveLength(0);

    oldRead.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(holderStopped).toBe(true);
    expect(states).toEqual(['typing', 'stopped']);
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke')).toHaveLength(0);
    expect(await h.store.getSecret(binding.id, 'chert_api_key')).toBeDefined();

    stopTyping.resolve();
    await Promise.all([disconnecting, reconciling]);
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke')).toHaveLength(1);
    expect(await h.store.getSecret(binding.id, 'chert_api_key')).toBeUndefined();
    answer.resolve('reply');
    await answering;
    expect(states).toEqual(['typing', 'stopped']);
    await supervisor.stop();
  });
});
