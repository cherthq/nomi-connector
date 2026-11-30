import { describe, expect, it } from 'vitest';
import { baseOrigin, headerProblems, report, runSmoke, type Check } from '../scripts/smoke.js';
import { Ops } from '../src/ops.js';
import { MemoryStore } from '../src/store/memory.js';
import { createApp } from '../src/web/app.js';
import { harness } from './helpers/setup-fakes.js';

const OPERATOR_TOKEN = 'operator-token-for-tests-0123456789abcdef';

/** The connector's app behind a fetch, as the smoke test would reach it over the network. */
function connector(options: { operatorToken?: string; storeDown?: boolean } = {}) {
  const h = harness({ operatorToken: options.operatorToken });
  const store = options.storeDown
    ? Object.assign(new MemoryStore(), { ping: async () => { throw new Error('down'); } })
    : h.store;
  const ops = new Ops({ store, log: h.log, env: { BUILD_COMMIT: 'b8c5f3b' } });
  const app = createApp({ setup: h.setup, sealer: h.sealer, config: h.config, log: h.log, clock: h.now, ops });
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init))) as typeof fetch;
  return { base: h.config.publicOrigin, fetcher };
}

const byName = (checks: Check[]) => Object.fromEntries(checks.map(c => [c.name, `${c.status} ${c.detail}`]));

describe('post-deploy smoke test', () => {
  it('passes every check against the connector and skips the token check without a token', async () => {
    const { base, fetcher } = connector({ operatorToken: OPERATOR_TOKEN });
    const checks = await runSmoke(base, { fetch: fetcher });
    expect(byName(checks)).toEqual({
      'healthz': 'pass 200',
      'readyz': 'pass 200',
      'home page with CSP and security headers': 'pass 200',
      'cross-origin POST /setup/start refused': 'pass 403',
      '/operator/bindings without a token': 'pass 404',
      '/operator/summary without a token': 'pass 404',
      '/operator/summary with a wrong token': 'pass 404',
      '/operator/summary with OPERATOR_TOKEN': 'skip OPERATOR_TOKEN not set',
    });
    expect(report(base, checks).at(-1)).toBe('8 checks: 7 passed, 0 failed, 1 skipped');
  });

  it('checks the operator route with the token and never prints it', async () => {
    const { base, fetcher } = connector({ operatorToken: OPERATOR_TOKEN });
    const checks = await runSmoke(base, { fetch: fetcher, token: OPERATOR_TOKEN });
    expect(byName(checks)['/operator/summary with OPERATOR_TOKEN']).toBe('pass 200, commit b8c5f3b');
    const lines = report(base, checks);
    expect(lines.at(-1)).toBe('8 checks: 8 passed, 0 failed, 0 skipped');
    expect(lines.join('\n')).not.toContain(OPERATOR_TOKEN);
  });

  it('fails readiness when the store is down, and the token check when the token is wrong', async () => {
    const { base, fetcher } = connector({ operatorToken: OPERATOR_TOKEN, storeDown: true });
    const checks = await runSmoke(base, { fetch: fetcher, token: `${OPERATOR_TOKEN}-old` });
    const named = byName(checks);
    expect(named.readyz).toBe('fail 503, expected 200');
    expect(named['/operator/summary with OPERATOR_TOKEN']).toBe('fail 404, expected 200');
    expect(named.healthz).toBe('pass 200');
    const lines = report(base, checks);
    expect(lines).toContain('FAIL  readyz: 503, expected 200');
    expect(lines.join('\n')).not.toContain(OPERATOR_TOKEN);
  });

  it('names missing security headers and a network failure without detail', async () => {
    const { base, fetcher } = connector();
    const stripped = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetcher(input, init);
      if (new URL(String(input)).pathname !== '/') return res;
      const headers = new Headers(res.headers);
      headers.delete('x-frame-options');
      headers.set('content-security-policy', "script-src 'unsafe-inline'");
      return new Response(await res.text(), { status: res.status, headers });
    }) as typeof fetch;
    expect(byName(await runSmoke(base, { fetch: stripped }))['home page with CSP and security headers'])
      .toBe("fail missing or wrong: CSP default-src 'none', CSP frame-ancestors 'none', CSP allows inline scripts, x-frame-options");

    const refused = (async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }) });
    }) as typeof fetch;
    const checks = await runSmoke(base, { fetch: refused });
    expect(byName(checks).healthz).toBe('fail TypeError ECONNREFUSED');
    expect(report(base, checks).join('\n')).not.toContain('10.0.0.1');
  });

  it('wants HSTS on https and accepts only http and https base URLs', () => {
    const headers = new Headers({
      'content-security-policy': "default-src 'none'; script-src 'nonce-x'; frame-ancestors 'none'",
      'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin',
    });
    expect(headerProblems(headers, false)).toEqual([]);
    expect(headerProblems(headers, true)).toEqual(['strict-transport-security']);
    expect(baseOrigin('https://connector.example.com/some/path?x=1')).toBe('https://connector.example.com');
    expect(() => baseOrigin('ftp://connector.example.com')).toThrow();
    expect(() => baseOrigin('not a url')).toThrow();
  });
});
