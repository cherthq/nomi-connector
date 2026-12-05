import { Analytics } from './analytics.js';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { ChertControl } from './chert/control.js';
import { voiceAvailable, type Config } from './config.js';
import { LineHolder } from './core/calls.js';
import { Companions } from './core/companion.js';
import { MessageLoop, recoverInterrupted, type NomiHandle } from './core/messages.js';
import { Secrets } from './core/secrets.js';
import { SetupService } from './core/setup.js';
import type { Logger } from './log.js';
import { NomiClient } from './nomi/client.js';
import { Ops } from './ops.js';
import { Sealer } from './seal.js';
import { MemoryStore } from './store/memory.js';
import { PostgresStore } from './store/postgres.js';
import type { AttentionReason, Binding, Store } from './store/types.js';
import { Supervisor } from './supervisor.js';
import { LiveKitRooms, type CallRooms } from './voice/room.js';
import { LiveKitVoice, type VoiceRunner } from './voice/session.js';
import { createApp } from './web/app.js';

/** How often setups untouched for a day are closed, so their message loops stop polling Chert. */
const SWEEP_MS = 30 * 60_000;

export interface ServiceOverrides {
  store?: Store;
  /** Rooms and voice for calls; tests pass fakes. Defaults follow the configuration. */
  rooms?: CallRooms;
  voice?: VoiceRunner;
  /** Listen on this port instead of `config.port` (0 picks a free one). */
  port?: number;
}

export interface Service {
  /** The address the HTTP server listens on. */
  readonly url: string;
  readonly store: Store;
  readonly setup: SetupService;
  readonly supervisor: Supervisor;
  /** Closes relay sockets first, then the HTTP server, then the store. */
  stop(): Promise<void>;
}

/** Builds and starts the whole connector: store, setup, message loops, line holders and the web pages. */
export async function startService(config: Config, log: Logger, overrides: ServiceOverrides = {}): Promise<Service> {
  const sealer = new Sealer(config.sealKeys, config.sessionKey);

  let store: Store;
  if (overrides.store) store = overrides.store;
  else if (config.databaseUrl) store = new PostgresStore(config.databaseUrl, { onError: error => log.error('store_connection_error', { error }) });
  else {
    if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is required in production');
    log.warn('store_in_memory');
    store = new MemoryStore();
  }
  await store.migrate();
  const uncertain = await recoverInterrupted(store, log);

  const control = new ChertControl(config.chertOrigin,undefined,config.nomiClientSecret);
  const secrets = new Secrets(store, sealer,control);
  const companions = new Companions();
  const nomiClient = (apiKey: string) => new NomiClient({ apiKey, origin: config.nomiOrigin });
  const nomiFor = async (binding: Pick<Binding, 'id' | 'nomiId' | 'nomiName'>): Promise<NomiHandle | undefined> => {
    const apiKey = await secrets.get(binding.id, 'nomi_api_key');
    if (!apiKey || !binding.nomiId) return undefined;
    try {
      return { client: nomiClient(apiKey), nomiId: binding.nomiId, nomiName: binding.nomiName ?? 'your Nomi' };
    } catch {
      return undefined; // a stored key that no longer has a valid key shape
    }
  };

  // Hooks reach the supervisor through this reference; it is created after the setup service.
  let supervisor: Supervisor | undefined;
  const bindingChanged = (id: string) => supervisor?.bindingChanged(id);
  const setup = new SetupService({ store, secrets, sealer, control, nomi: nomiClient, config, log, hooks: { bindingChanged } });

  const voice = overrides.voice ?? (voiceAvailable(config)
    ? new LiveKitVoice({
      openaiApiKey: config.openaiApiKey!, sttModel: config.voice.sttModel, ttsModel: config.voice.ttsModel,
      ttsVoice: config.voice.ttsVoice, thinkingCueMs: config.voice.thinkingCueMs, sttStreaming: config.voice.sttStreaming,
    }, log)
    : undefined);
  const rooms = overrides.rooms ?? (config.livekit ? new LiveKitRooms(config.livekit) : undefined);
  if (voice) void voice.prewarm().catch(() => log.warn('voice_prewarm_failed'));

  /**
   * A problem found on a call reaches the binding, so the page shows it and the person can fix it. A key problem pauses
   * the binding (texts would fail too); a line problem only turns calls off, and texts go on.
   */
  const callAttention = async (bindingId: string, reason: AttentionReason): Promise<void> => {
    const current = await store.getBinding(bindingId);
    if (!current || current.state !== 'ready' || current.reason === reason) return;
    const keyProblem = reason === 'nomi_key_invalid' || reason === 'nomi_missing' || reason === 'chert_key_invalid';
    await store.updateBinding(bindingId, keyProblem ? { state: 'needs_attention', reason } : { reason });
    log.warn('binding_call_attention', { binding_id: bindingId, reason });
    bindingChanged(bindingId);
  };

  supervisor = new Supervisor({
    store, log, companions, pollIntervalMs: config.pollIntervalMs,
    messageLoop: binding => new MessageLoop({
      store, secrets, control, companions, log, publicOrigin: config.publicOrigin, bindingChanged,
      nomiFor: b => nomiFor(b),
      tryPair: (id, message) => setup.tryPair(id, message),
      tryConfirm: (id, message) => setup.tryConfirm(id, message),
    }, binding),
    lineHolder: binding => {
      if (!voice || !rooms) return undefined;
      const holder = new LineHolder({
        binding, store, secrets, control, companions, config, log, rooms, voice,
        nomiFor: async id => {
          const current = await store.getBinding(id);
          return current ? nomiFor(current) : undefined;
        },
      });
      holder.on('attention', reason => {
        callAttention(binding.id, reason).catch(error => log.error('call_attention_failed', { binding_id: binding.id, error }));
      });
      return holder;
    },
  });

  const ops = new Ops({ store, log, running: () => supervisor?.counts() ?? { loops: 0, holders: 0 } });
  const analytics = new Analytics(store, log);
  const app = createApp({ setup, sealer, config, log, ops, analytics });
  const prune = () => store.pruneAnalytics(new Date(Date.now() - 90 * 86_400_000)).catch(() => log.warn('analytics_prune_failed'));
  void prune();
  const analyticsSweep = setInterval(() => { void prune(); }, 24 * 60 * 60_000);
  analyticsSweep.unref();
  const server = serve({ fetch: app.fetch, port: overrides.port ?? config.port, hostname: overrides.port === undefined ? '0.0.0.0' : '127.0.0.1' });
  await new Promise<void>(resolve => (server.listening ? resolve() : server.once('listening', () => resolve())));
  const port = (server.address() as AddressInfo).port;
  await supervisor.start();
  const sweep = setInterval(() => {
    setup.sweepAbandoned().catch(error => log.error('sweep_failed', { error }));
  }, SWEEP_MS);
  sweep.unref();
  log.info('connector_started', { port, voice: Boolean(voice && rooms), store: overrides.store ? 'injected' : config.databaseUrl ? 'postgres' : 'memory', uncertain_after_restart: uncertain });

  let stopping: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    setup,
    supervisor,
    stop() {
      stopping ??= (async () => {
        clearInterval(sweep);
        clearInterval(analyticsSweep);
        // Relay sockets close first, so a new deployment can take the line at once.
        await supervisor!.stop().catch(error => log.error('supervisor_stop_failed', { error }));
        await new Promise<void>(resolve => server.close(() => resolve()));
        await analytics.flush();
        await store.close().catch(() => undefined);
      })();
      return stopping;
    },
  };
}
