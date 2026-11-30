/**
 * Post-deploy smoke test against a running connector.
 *
 * Checks: `/healthz` 200, `/readyz` 200, the home page 200 with its content security policy and security headers, a
 * cross-origin POST to `/setup/start` refused with 403, both operator routes 404 without a token and with a wrong one,
 * and, when `OPERATOR_TOKEN` is set, `/operator/summary` 200 with it. It prints PASS, FAIL or SKIP per check and exits 1
 * when any check fails. It never prints the token, a response body or a header value.
 *
 * Run: node scripts/smoke.ts https://connector.example.com   (Node 22.18 or newer runs TypeScript directly)
 * Environment: OPERATOR_TOKEN (optional).
 */
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export type CheckStatus = 'pass' | 'fail' | 'skip';

export interface Check {
  name: string;
  status: CheckStatus;
  /** A status code or a short reason. Never a body, a header value or the token. */
  detail: string;
}

export interface SmokeOptions {
  /** The operator token; without it the authorized operator check is skipped. */
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** An origin no browser page of the connector is served from. */
const FOREIGN_ORIGIN = 'https://cross-origin.invalid';

const SECURITY_HEADERS: Record<string, string> = {
  'x-frame-options': 'deny',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

/** The base URL's origin; throws on anything but http or https. */
export function baseOrigin(base: string): string {
  const url = new URL(base);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The base URL must start with https:// or http://');
  return url.origin;
}

function expectStatus(got: number, want: number): Omit<Check, 'name'> {
  return got === want ? { status: 'pass', detail: String(got) } : { status: 'fail', detail: `${got}, expected ${want}` };
}

/** Problems with the home page's headers, by name only. */
export function headerProblems(headers: Headers, https: boolean): string[] {
  const problems: string[] = [];
  const csp = headers.get('content-security-policy') ?? '';
  if (!/(^|;)\s*default-src 'none'/.test(csp)) problems.push("CSP default-src 'none'");
  if (!/(^|;)\s*frame-ancestors 'none'/.test(csp)) problems.push("CSP frame-ancestors 'none'");
  if (/script-src[^;]*'unsafe-inline'/.test(csp)) problems.push('CSP allows inline scripts');
  for (const [name, want] of Object.entries(SECURITY_HEADERS)) {
    if ((headers.get(name) ?? '').toLowerCase() !== want) problems.push(name);
  }
  if (https && !headers.get('strict-transport-security')) problems.push('strict-transport-security');
  return problems;
}

export async function runSmoke(base: string, options: SmokeOptions = {}): Promise<Check[]> {
  const origin = baseOrigin(base);
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const request = async (path: string, init: RequestInit = {}) => {
    const res = await doFetch(`${origin}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), ...init });
    await res.arrayBuffer().catch(() => undefined); // read to the end, so the connection is free
    return res;
  };
  const checks: Check[] = [];
  const check = async (name: string, run: () => Promise<Omit<Check, 'name'>>) => {
    try {
      checks.push({ name, ...(await run()) });
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? (error.cause as Error & { code?: string }).code : undefined;
      checks.push({ name, status: 'fail', detail: [error instanceof Error ? error.name : 'error', cause].filter(Boolean).join(' ') });
    }
  };

  await check('healthz', async () => expectStatus((await request('/healthz')).status, 200));
  await check('readyz', async () => expectStatus((await request('/readyz')).status, 200));
  await check('home page with CSP and security headers', async () => {
    const res = await request('/');
    if (res.status !== 200) return expectStatus(res.status, 200);
    const problems = headerProblems(res.headers, origin.startsWith('https:'));
    return problems.length ? { status: 'fail', detail: `missing or wrong: ${problems.join(', ')}` } : { status: 'pass', detail: '200' };
  });
  await check('cross-origin POST /setup/start refused', async () => {
    const res = await request('/setup/start', {
      method: 'POST', body: '', headers: { origin: FOREIGN_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    });
    return expectStatus(res.status, 403);
  });
  for (const path of ['/operator/bindings', '/operator/summary']) {
    await check(`${path} without a token`, async () => expectStatus((await request(path)).status, 404));
  }
  await check('/operator/summary with a wrong token', async () => {
    const wrong = randomBytes(24).toString('hex');
    return expectStatus((await request('/operator/summary', { headers: { authorization: `Bearer ${wrong}` } })).status, 404);
  });
  if (!options.token) {
    checks.push({ name: '/operator/summary with OPERATOR_TOKEN', status: 'skip', detail: 'OPERATOR_TOKEN not set' });
  } else {
    const token = options.token;
    await check('/operator/summary with OPERATOR_TOKEN', async () => {
      const res = await doFetch(`${origin}/operator/summary`, {
        redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { authorization: `Bearer ${token}` },
      });
      if (res.status !== 200) {
        await res.arrayBuffer().catch(() => undefined);
        return expectStatus(res.status, 200);
      }
      const body = await res.json() as { commit?: unknown; bindings?: unknown };
      if (typeof body.bindings !== 'object' || body.bindings === null) return { status: 'fail', detail: '200 without binding counts' };
      const commit = typeof body.commit === 'string' && /^[0-9a-f]{7,40}$/.test(body.commit) ? `, commit ${body.commit.slice(0, 12)}` : '';
      return { status: 'pass', detail: `200${commit}` };
    });
  }
  return checks;
}

/** The printed report: one line per check, then the totals. */
export function report(origin: string, checks: Check[]): string[] {
  const count = (status: CheckStatus) => checks.filter(c => c.status === status).length;
  return [
    `smoke ${origin}`,
    ...checks.map(c => `${c.status.toUpperCase().padEnd(4)}  ${c.name}: ${c.detail}`),
    `${checks.length} checks: ${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped`,
  ];
}

async function main(argv: string[]): Promise<number> {
  const base = argv[2];
  let origin: string;
  try {
    if (!base) throw new Error('missing');
    origin = baseOrigin(base);
  } catch {
    process.stderr.write('Usage: node scripts/smoke.ts <base-url>   (set OPERATOR_TOKEN to check the operator route with it)\n');
    return 2;
  }
  const checks = await runSmoke(origin, { token: process.env.OPERATOR_TOKEN || undefined });
  process.stdout.write(`${report(origin, checks).join('\n')}\n`);
  return checks.some(c => c.status === 'fail') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv).then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
