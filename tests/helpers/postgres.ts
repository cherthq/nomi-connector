import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A throwaway Postgres cluster for one test file: initdb in a temporary folder, a free local port, removed afterwards.
 * Uses NOMI_TEST_POSTGRES_BIN, else a Homebrew Postgres 16, else the binaries on PATH. Returns undefined when none exists,
 * so the Postgres tests skip on a machine without Postgres instead of failing.
 */
export interface TestPostgres { url: string; stop(): Promise<void> }

function binFolder(): string | undefined {
  const candidates = [process.env.NOMI_TEST_POSTGRES_BIN, '/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin', '/usr/lib/postgresql/16/bin'];
  for (const folder of candidates) if (folder && existsSync(join(folder, 'initdb'))) return folder;
  try {
    const path = execFileSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' }).trim();
    return path ? path.replace(/\/initdb$/, '') : undefined;
  } catch {
    return undefined;
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

export async function startPostgres(): Promise<TestPostgres | undefined> {
  const bin = binFolder();
  if (!bin) return undefined;
  const dir = mkdtempSync(join(tmpdir(), 'nomi-connector-pg-'));
  execFileSync(join(bin, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '--auth=trust', '--no-sync', '-E', 'UTF8'], { stdio: 'ignore' });
  const port = await freePort();
  const server: ChildProcess = spawn(join(bin, 'postgres'), ['-D', join(dir, 'data'), '-p', String(port), '-k', dir, '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off'], { stdio: 'ignore' });
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
  for (let i = 0; i < 100; i += 1) {
    try {
      execFileSync(join(bin, 'pg_isready'), ['-h', '127.0.0.1', '-p', String(port)], { stdio: 'ignore' });
      break;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  return {
    url,
    async stop() {
      await new Promise<void>(resolve => {
        server.once('exit', () => resolve());
        server.kill('SIGINT');
        setTimeout(resolve, 5000).unref();
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
