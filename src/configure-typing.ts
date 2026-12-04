import { ChertTyping } from './chert/typing.js';
import { loadConfig } from './config.js';
import { Secrets } from './core/secrets.js';
import { configureTyping } from './core/typing-settings.js';
import { Sealer } from './seal.js';
import { PostgresStore } from './store/postgres.js';

/** Run on the connector host: node dist/src/configure-typing.js < private-settings.json */
async function main(): Promise<void> {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += String(chunk);
    if (raw.length > 16_384) throw new Error('input_too_large');
  }
  const input: unknown = JSON.parse(raw);
  const config = loadConfig();
  if (!config.databaseUrl) throw new Error('database_required');
  const store = new PostgresStore(config.databaseUrl);
  try {
    await configureTyping(input, store, new Secrets(store, new Sealer(config.sealKeys, config.sessionKey)), new ChertTyping(config.chertMessagingOrigin));
    process.stdout.write('Typing settings saved.\n');
  } finally { await store.close(); }
}
main().catch(() => { process.stderr.write('Typing settings were not saved. Check the binding scope, messaging signing secret and canonical chat ID.\n'); process.exitCode = 1; });
