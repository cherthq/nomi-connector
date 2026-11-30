#!/usr/bin/env node
/**
 * One command to get a working copy ready: `npm run setup`.
 *
 * 1. Checks the Node version against package.json `engines`.
 * 2. Installs dependencies with `npm ci` when they are missing or older than the lockfile.
 * 3. Creates `.env` from `.env.example` with a fresh random seal key, when `.env` does not exist yet. An existing
 *    `.env` is never changed.
 * 4. Reports what works without accounts and what needs them: the local service and every test need none; a real
 *    Postgres for the store tests is found automatically; calls need LiveKit and OpenAI settings.
 *
 * Plain JavaScript on purpose: it runs on every supported Node version before anything is installed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const say = line => process.stdout.write(`${line}\n`);
const ok = line => say(`  ok    ${line}`);
const note = line => say(`  note  ${line}`);
const fail = line => { say(`  fail  ${line}`); process.exitCode = 1; };

say('Nomi connector setup');

// 1. Node version
const wanted = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines?.node ?? '>=22.12';
const [minMajor, minMinor] = (/(\d+)\.(\d+)/.exec(wanted) ?? [, '22', '12']).slice(1).map(Number);
const [major, minor] = process.versions.node.split('.').map(Number);
if (major > minMajor || (major === minMajor && minor >= minMinor)) ok(`Node ${process.versions.node} (needs ${wanted})`);
else {
  fail(`Node ${process.versions.node} is too old: needs ${wanted}. With nvm: nvm install && nvm use (reads .nvmrc).`);
  process.exit(1);
}

// 2. Dependencies
const lock = join(root, 'package-lock.json');
const installed = join(root, 'node_modules', '.package-lock.json');
const stale = !existsSync(installed) || statSync(installed).mtimeMs < statSync(lock).mtimeMs;
if (stale) {
  say('  ...   installing dependencies (npm ci)');
  const result = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) { fail('npm ci failed; see the output above'); process.exit(1); }
  ok('dependencies installed');
} else ok('dependencies up to date');

// 3. .env
const envFile = join(root, '.env');
if (existsSync(envFile)) ok('.env exists; left as it is');
else {
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  const key = randomBytes(32).toString('base64');
  writeFileSync(envFile, example.replace(/^CONNECTOR_SEAL_KEY=$/m, `CONNECTOR_SEAL_KEY=${key}`), { mode: 0o600 });
  ok('.env created with a fresh random seal key (never commit it; .gitignore excludes it)');
}

// 4. What works now
const env = Object.fromEntries(readFileSync(envFile, 'utf8').split('\n')
  .filter(line => /^[A-Z_][A-Z0-9_]*=/.test(line)).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
env.DATABASE_URL ? ok('DATABASE_URL set: state goes to Postgres') : note('no DATABASE_URL: npm run dev keeps state in memory (fine for local work)');
const voice = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'OPENAI_API_KEY'].every(name => env[name]);
voice ? ok('LiveKit and OpenAI set: FaceTime Audio is on') : note('no LiveKit or OpenAI settings: the service serves texts only (tests need none)');

const postgres = [process.env.NOMI_TEST_POSTGRES_BIN, '/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin', '/usr/lib/postgresql/16/bin']
  .find(folder => folder && existsSync(join(folder, 'initdb')));
let onPath = false;
if (!postgres) { try { execFileSync('sh', ['-c', 'command -v initdb'], { stdio: 'ignore' }); onPath = true; } catch { onPath = false; } }
postgres || onPath
  ? ok('Postgres binaries found: the store tests run against a throwaway cluster')
  : note('no Postgres 16 binaries: install them (brew install postgresql@16, or apt install postgresql-16) or set NOMI_TEST_POSTGRES_BIN; the Postgres store tests fail without them');

say('');
say('Next:');
say('  npm run check     typecheck, every test, build');
say('  npm run dev       the service on http://localhost:8080');
say('  npm run preview   every setup and status page with sample data');
