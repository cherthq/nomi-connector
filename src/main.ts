import { loadConfig } from './config.js';
import { createLogger } from './log.js';
import { startService } from './service.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger();
  const service = await startService(config, log);
  let stopping = false;
  const stop = async (signal: string, code = 0) => {
    if (stopping) return;
    stopping = true;
    log.info('connector_stopping', { signal });
    await service.stop();
    log.info('connector_stopped', {});
    process.exit(code);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
  // Last line of defence. A rejection nobody handled is a bug to fix, but it must not end every live call: log it and
  // carry on. An uncaught exception may leave state half changed, so the process stops cleanly and the platform
  // restarts it.
  process.on('unhandledRejection', error => log.error('unhandled_rejection', { error }));
  process.on('uncaughtException', error => {
    log.error('uncaught_exception', { error });
    void stop('uncaughtException', 1);
  });
}

main().catch(error => {
  // Only the message, cut short: a start failure must not print configuration values.
  const message = error instanceof Error ? error.message.slice(0, 200) : 'unknown';
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level: 'error', event: 'connector_failed_to_start', error: message })}\n`);
  process.exit(1);
});
