import { serve } from '@hono/node-server';
import { ChertControl } from './chert/control.js';
import { loadConfig, voiceAvailable } from './config.js';
import { LineHolder, type NomiLink } from './core/calls.js';
import { Companions } from './core/companion.js';
import { MessageLoop, recoverInterrupted, type NomiHandle } from './core/messages.js';
import { Secrets } from './core/secrets.js';
import { SetupService } from './core/setup.js';
import { createLogger } from './log.js';
import { NomiClient } from './nomi/client.js';
import { Sealer } from './seal.js';
import { MemoryStore } from './store/memory.js';
import { PostgresStore } from './store/postgres.js';
import type { Binding, Store } from './store/types.js';
import { Supervisor } from './supervisor.js';
import { LiveKitRooms } from './voice/room.js';
import { LiveKitVoice } from './voice/session.js';
import { createApp } from './web/app.js';

/** How often setups untouched for a day are closed, so their message loops stop polling Chert. */
const SWEEP_MS = 30 * 60_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger();
  const sealer = new Sealer(config.sealKeys);

  let store: Store;
  if (config.databaseUrl) {
    store = new PostgresStore(config.databaseUrl, { ssl: /[?&]sslmode=require/.test(config.databaseUrl) });
  } else {
    if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is required in production');
    log.warn('store_in_memory');
    store = new MemoryStore();
  }
  await store.migrate();
  const uncertain = await recoverInterrupted(store, log);

  const secrets = new Secrets(store, sealer);
  const control = new ChertControl(config.chertOrigin);
  const companions = new Companions();
  const nomiClient = (apiKey: string) => new NomiClient({ apiKey, origin: config.nomiOrigin });
  const nomiFor = async (binding: Pick<Binding, 'id' | 'nomiId' | 'nomiName'>): Promise<NomiHandle | undefined> => {
    const apiKey = await secrets.get(binding.id, 'nomi_api_key');
    if (!apiKey || !binding.nomiId) return undefined;
    try {
      return { client: nomiClient(apiKey), nomiId: binding.nomiId, nomiName: binding.nomiName ?? 'your Nomi' };
    } catch {
      return undefined; // a stored key that is no longer a valid key shape
    }
  };

  // The supervisor is created below; hooks reach it through this reference.
  let supervisor: Supervisor | undefined;
  const bindingChanged = (id: string) => supervisor?.bindingChanged(id);
  const setup = new SetupService({ store, secrets, sealer, control, nomi: nomiClient, config, log, hooks: { bindingChanged } });

  const voice = voiceAvailable(config)
    ? new LiveKitVoice({
      openaiApiKey: config.openaiApiKey!, sttModel: config.voice.sttModel, ttsModel: config.voice.ttsModel,
      ttsVoice: config.voice.ttsVoice, thinkingCueMs: config.voice.thinkingCueMs, sttStreaming: config.voice.sttStreaming,
    }, log)
    : undefined;
  const rooms = config.livekit ? new LiveKitRooms(config.livekit) : undefined;
  if (voice) void voice.prewarm().catch(() => log.warn('voice_prewarm_failed'));

  supervisor = new Supervisor({
    store, log, pollIntervalMs: config.pollIntervalMs,
    messageLoop: binding => new MessageLoop({
      store, secrets, control, companions, log, publicOrigin: config.publicOrigin, bindingChanged,
      nomiFor: b => nomiFor(b),
      tryPair: (id, message) => setup.tryPair(id, message),
    }, binding),
    lineHolder: binding => {
      if (!voice || !rooms) return undefined;
      return new LineHolder({
        binding, store, secrets, control, companions, config, log, rooms, voice,
        nomiFor: async id => {
          const current = await store.getBinding(id);
          const handle = current ? await nomiFor(current) : undefined;
          return handle ? ({ client: handle.client, nomiId: handle.nomiId, nomiName: handle.nomiName } satisfies NomiLink) : undefined;
        },
      });
    },
  });

  const app = createApp({ setup, sealer, config, log });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' });
  await supervisor.start();
  const sweep = setInterval(() => {
    setup.sweepAbandoned().catch(error => log.error('sweep_failed', { error }));
  }, SWEEP_MS);
  sweep.unref();
  log.info('connector_started', { port: config.port, voice: Boolean(voice), store: config.databaseUrl ? 'postgres' : 'memory', uncertain_after_restart: uncertain });

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('connector_stopping', { signal });
    clearInterval(sweep);
    // Relay sockets close first, so a new deployment can take the line at once.
    await supervisor?.stop().catch(error => log.error('supervisor_stop_failed', { error }));
    await new Promise<void>(resolve => server.close(() => resolve()));
    await store.close().catch(() => undefined);
    log.info('connector_stopped', {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level: 'error', event: 'connector_failed_to_start', error: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })}\n`);
  process.exit(1);
});
