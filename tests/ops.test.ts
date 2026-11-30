import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import {
  buildCommit, CALLS_CAP, codeKey, compactSummary, countCalls, countReplies, countTexts, median, Ops, READY_REUSE_MS,
} from '../src/ops.js';
import { startService } from '../src/service.js';
import { MemoryStore } from '../src/store/memory.js';
import type { CallRecord, InboundMessage, InboundTally, Store } from '../src/store/types.js';
import { createApp } from '../src/web/app.js';
import { CREDENTIAL_PATTERN, harness, NOMI_KEY, OWNER_PHONE, ready, TOKENS } from './helpers/setup-fakes.js';

const OPERATOR_TOKEN = 'operator-token-for-tests-0123456789abcdef';
const AUTH = { authorization: `Bearer ${OPERATOR_TOKEN}` };
/** Words a person might text; none may appear in any operator answer. */
const WORDS = 'meet me at the lake at noon';
const FAILURE = 'connect ECONNREFUSED db.internal.example:5432 password=hunter2';

const silent = createLogger(() => {});

/** A store whose ping fails, hangs, or counts calls. */
class ProbeStore extends MemoryStore {
  pings = 0;
  mode: 'ok' | 'fail' | 'hang' = 'ok';
  release: (() => void) | undefined;
  override async ping(): Promise<void> {
    this.pings += 1;
    if (this.mode === 'fail') throw new Error(FAILURE);
    if (this.mode === 'hang') await new Promise<void>(resolve => { this.release = resolve; });
  }
}

const inbound = (bindingId: string, chertMessageId: string, patch: Partial<InboundMessage>): Omit<InboundMessage, 'receivedAt' | 'updatedAt'> => ({
  bindingId, chertMessageId, chertCreatedAt: new Date(), state: 'queued', textSealed: null, replySealed: null, replyChertId: null,
  replyChertState: null, outcome: null, attempts: 0, notBefore: null, ...patch,
});

const call = (bindingId: string, callId: string, patch: Partial<CallRecord>): CallRecord => ({
  bindingId, callId, state: 'ended', reason: 'caller_left', room: null, offeredAt: new Date(), decidedAt: null, bridgeReadyAt: null,
  endedAt: null, metrics: {}, ...patch,
});

/** One text in every final state, a few calls inside the window and one outside it. */
async function seed(store: Store, bindingId: string): Promise<void> {
  const rows: Array<[string, Partial<InboundMessage>]> = [
    ['q1', { state: 'queued', textSealed: WORDS }],
    ['p1', { state: 'reply_pending', replySealed: WORDS }],
    ['r1', { state: 'replied', replyChertId: 'out-1', replyChertState: 'sent' }],
    ['r2', { state: 'replied', replyChertId: 'out-2', replyChertState: 'sent' }],
    ['r3', { state: 'replied', replyChertId: 'out-3', replyChertState: 'queued' }],
    ['u1', { state: 'nomi_uncertain', outcome: 'no_reply' }],
    ['u2', { state: 'nomi_uncertain', outcome: 'interrupted' }],
    ['k1', { state: 'reply_unknown', outcome: 'timeout' }],
    ['f1', { state: 'failed', outcome: 'nomi_quota' }],
    ['f2', { state: 'failed', outcome: 'nomi_quota' }],
    ['f3', { state: 'failed', outcome: WORDS }],
    ['e1', { state: 'expired', outcome: 'stale' }],
    ['s1', { state: 'skipped', outcome: 'unsupported_content' }],
  ];
  for (const [id, patch] of rows) await store.insertInbound(inbound(bindingId, id, patch));
  const now = Date.now();
  await store.upsertCall(call(bindingId, 'c1', { metrics: { turns: 4, greeting_ms: 800, first_audio_p50_ms: 1200, nomi_p50_ms: 900 } }));
  await store.upsertCall(call(bindingId, 'c2', { metrics: { turns: 2, greeting_ms: 1000, first_audio_p50_ms: 1600, nomi_p50_ms: 1300 } }));
  await store.upsertCall(call(bindingId, 'c3', { state: 'failed', reason: 'bridge_timeout', metrics: { turns: 0, greeting_ms: 3000 } }));
  await store.upsertCall(call(bindingId, 'c4', { state: 'declined', reason: 'not_owner' }));
  await store.upsertCall(call(bindingId, 'old', { offeredAt: new Date(now - 25 * 3_600_000), metrics: { turns: 99 } }));
}

function expectNothingPrivate(text: string): void {
  expect(text).not.toMatch(CREDENTIAL_PATTERN);
  for (const secret of [WORDS, NOMI_KEY, OWNER_PHONE, '4155550100', '0100', 'Ava', TOKENS.apiKey, OPERATOR_TOKEN, FAILURE, 'hunter2', 'db.internal']) {
    expect(text).not.toContain(secret);
  }
}

describe('operator counts', () => {
  it('turns stored codes into count keys and nothing else', () => {
    expect(codeKey(null)).toBe('none');
    expect(codeKey('nomi_quota')).toBe('nomi_quota');
    expect(codeKey('chert:rate_limited')).toBe('chert:rate_limited');
    expect(codeKey(WORDS)).toBe('other');
    expect(codeKey('x'.repeat(65))).toBe('other');
  });

  it('reads the build commit from the platform, then the build, and only when it is a commit id', () => {
    expect(buildCommit({ RAILWAY_GIT_COMMIT_SHA: 'ABCDEF1234567', BUILD_COMMIT: '1111111' })).toBe('abcdef1234567');
    expect(buildCommit({ BUILD_COMMIT: 'b8c5f3b' })).toBe('b8c5f3b');
    expect(buildCommit({ RAILWAY_GIT_COMMIT_SHA: 'not a commit', BUILD_COMMIT: 'b8c5f3b' })).toBe('b8c5f3b');
    expect(buildCommit({ BUILD_COMMIT: 'postgres://user:pass@host/db' })).toBeNull();
    expect(buildCommit({})).toBeNull();
  });

  it('takes the median of odd and even counts', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });

  it('splits texts into final states, failures by outcome, and replies by Chert state', () => {
    const tallies: InboundTally[] = [
      { state: 'queued', outcome: null, replyChertState: null, count: 2 },
      { state: 'nomi_pending', outcome: null, replyChertState: null, count: 1 },
      { state: 'reply_pending', outcome: null, replyChertState: null, count: 1 },
      { state: 'replied', outcome: null, replyChertState: 'sent', count: 5 },
      { state: 'replied', outcome: null, replyChertState: null, count: 1 },
      { state: 'nomi_uncertain', outcome: 'interrupted', replyChertState: null, count: 1 },
      { state: 'reply_unknown', outcome: 'timeout', replyChertState: null, count: 2 },
      { state: 'failed', outcome: 'nomi_quota', replyChertState: null, count: 3 },
      { state: 'failed', outcome: 'too_long', replyChertState: null, count: 1 },
      { state: 'expired', outcome: 'stale', replyChertState: null, count: 1 },
      { state: 'skipped', outcome: 'unsupported_content', replyChertState: null, count: 1 },
    ];
    const texts = countTexts(tallies);
    expect(texts).toEqual({
      total: 19, open: 4, replied: 6, uncertain: { total: 1, by_outcome: { interrupted: 1 } }, reply_unknown: 2,
      failed: { total: 4, by_outcome: { nomi_quota: 3, too_long: 1 } }, expired: 1, skipped: 1,
    });
    // Every state lands in exactly one bucket.
    expect(texts.open + texts.replied + texts.uncertain.total + texts.reply_unknown + texts.failed.total + texts.expired + texts.skipped).toBe(texts.total);
    expect(countReplies(tallies)).toEqual({ sent: 6, pending: 1, unknown: 2, chert_states: { sent: 5, none: 1 } });
  });

  it('counts calls by state and reason, with the median and max of each metric', () => {
    const calls = [
      call('b', '1', { metrics: { turns: 4, greeting_ms: 800, first_audio_p50_ms: 1200 } }),
      call('b', '2', { metrics: { turns: 2, greeting_ms: 1001, first_audio_p50_ms: 1601 } }),
      call('b', '3', { state: 'failed', reason: 'bridge_timeout', metrics: { turns: 0, 'bad key': 5, nan: Number.NaN } }),
      call('b', '4', { state: 'declined', reason: null }),
    ];
    expect(countCalls(calls, CALLS_CAP)).toEqual({
      total: 4, capped: false,
      states: {
        ended: { total: 2, by_outcome: { caller_left: 2 } },
        failed: { total: 1, by_outcome: { bridge_timeout: 1 } },
        declined: { total: 1, by_outcome: { none: 1 } },
      },
      metrics: {
        first_audio_p50_ms: { calls: 2, median: 1401, max: 1601 },
        greeting_ms: { calls: 2, median: 901, max: 1001 },
        turns: { calls: 3, median: 2, max: 4 },
      },
    });
    expect(countCalls(calls, 4).capped).toBe(true);
  });

  it('reports the last 24 hours, the running work, uptime and commit from the store', async () => {
    const store = new MemoryStore();
    const { id } = await store.createBinding();
    await seed(store, id);
    const ops = new Ops({
      store, log: silent, running: () => ({ loops: 3, holders: 1 }), uptime: () => 125.9, env: { RAILWAY_GIT_COMMIT_SHA: 'b8c5f3b' },
    });
    const activity = await ops.activity();
    expect(activity.window_hours).toBe(24);
    expect(activity.process).toMatchObject({ uptime_s: 125, commit: 'b8c5f3b' });
    expect(activity.supervisor).toEqual({ loops: 3, holders: 1 });
    expect(activity.texts).toEqual({
      total: 13, open: 2, replied: 3, uncertain: { total: 2, by_outcome: { no_reply: 1, interrupted: 1 } }, reply_unknown: 1,
      failed: { total: 3, by_outcome: { nomi_quota: 2, other: 1 } }, expired: 1, skipped: 1,
    });
    expect(activity.replies).toEqual({ sent: 3, pending: 1, unknown: 1, chert_states: { sent: 2, queued: 1 } });
    expect(activity.calls.total).toBe(4);
    expect(activity.calls.metrics.turns).toEqual({ calls: 3, median: 2, max: 4 });
    expect(activity.calls.metrics.nomi_p50_ms).toEqual({ calls: 2, median: 1100, max: 1300 });
    expectNothingPrivate(JSON.stringify(activity));

    // Texts journaled more than 24 hours before the view are out of it.
    const later = new Ops({ store, log: silent, clock: () => new Date(Date.now() + 25 * 3_600_000) });
    const old = await later.activity();
    expect(old.texts.total).toBe(0);
    expect(old.supervisor).toBeNull();
  });
});

describe('readiness', () => {
  it('is ready when the store answers', async () => {
    const ops = new Ops({ store: new ProbeStore(), log: silent });
    expect(await ops.ready()).toEqual({ ok: true, store: 'ok' });
  });

  it('is not ready when the store fails, and says nothing about why beyond the kind', async () => {
    const store = new ProbeStore();
    store.mode = 'fail';
    const logs: string[] = [];
    const ops = new Ops({ store, log: createLogger(line => logs.push(line)) });
    const readiness = await ops.ready();
    expect(readiness).toEqual({ ok: false, store: 'error' });
    expect(logs.join('\n')).toContain('readiness_store_failed');
    expectNothingPrivate(JSON.stringify(readiness) + logs.join('\n'));
  });

  it('times out on a hung store, and a hung store gets one ping at a time', async () => {
    const store = new ProbeStore();
    store.mode = 'hang';
    let t = Date.now();
    const ops = new Ops({ store, log: silent, readyTimeoutMs: 20, clock: () => new Date(t) });
    expect(await ops.ready()).toEqual({ ok: false, store: 'timeout' });
    t += READY_REUSE_MS + 1;
    expect(await ops.ready()).toEqual({ ok: false, store: 'timeout' });
    expect(store.pings).toBe(1);
    store.release?.();
    await new Promise(resolve => setTimeout(resolve, 0));
    t += READY_REUSE_MS + 1;
    store.mode = 'ok';
    expect(await ops.ready()).toEqual({ ok: true, store: 'ok' });
    expect(store.pings).toBe(2);
  });

  it('runs one check for a burst of probes and reuses its answer for a second', async () => {
    const store = new ProbeStore();
    let t = Date.now();
    const ops = new Ops({ store, log: silent, clock: () => new Date(t) });
    const answers = await Promise.all([ops.ready(), ops.ready(), ops.ready()]);
    expect(answers.every(a => a.ok)).toBe(true);
    expect(store.pings).toBe(1);
    t += READY_REUSE_MS - 1;
    await ops.ready();
    expect(store.pings).toBe(1);
    t += 2;
    await ops.ready();
    expect(store.pings).toBe(2);
  });
});

describe('health, readiness and operator routes', () => {
  function app(options: { operatorToken?: string; store?: ProbeStore; wired?: boolean } = {}) {
    const h = harness({ operatorToken: options.operatorToken });
    const store = options.store ?? h.store;
    const ops = new Ops({ store, log: h.log, running: () => ({ loops: 1, holders: 0 }), env: { BUILD_COMMIT: 'b8c5f3b' } });
    const web = options.wired === false ? h.app : createApp({ setup: h.setup, sealer: h.sealer, config: h.config, log: h.log, clock: h.now, ops });
    return { h, web };
  }

  it('answers the health check without touching the store', async () => {
    const store = new ProbeStore();
    store.mode = 'fail';
    const { web } = app({ store });
    const res = await web.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(store.pings).toBe(0);
  });

  it('answers readiness 200 with a working store and 503 without, with the security headers and no detail', async () => {
    const good = await app().web.request('/readyz');
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ ok: true, store: 'ok' });
    expect(good.headers.get('cache-control')).toBe('no-store');
    expect(good.headers.get('content-security-policy')).toContain("default-src 'none'");

    const store = new ProbeStore();
    store.mode = 'fail';
    const { h, web } = app({ store });
    const bad = await web.request('/readyz');
    expect(bad.status).toBe(503);
    const text = await bad.text();
    expect(JSON.parse(text)).toEqual({ ok: false, store: 'error' });
    expectNothingPrivate(text + h.logs.join('\n'));

    const unwired = await app({ wired: false }).web.request('/readyz');
    expect(unwired.status).toBe(503);
  });

  it('hides both operator routes without the right bearer token', async () => {
    const off = app();
    for (const path of ['/operator/bindings', '/operator/summary']) {
      expect((await off.web.request(path, { headers: AUTH })).status).toBe(404);
    }
    const { web } = app({ operatorToken: OPERATOR_TOKEN });
    for (const path of ['/operator/bindings', '/operator/summary']) {
      expect((await web.request(path)).status).toBe(404);
      expect((await web.request(path, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}x` } })).status).toBe(404);
      expect((await web.request(path, { headers: { authorization: OPERATOR_TOKEN } })).status).toBe(404);
      expect((await web.request(path, { headers: { authorization: `bearer ${OPERATOR_TOKEN}` } })).status).toBe(404);
    }
    const unwired = app({ operatorToken: OPERATOR_TOKEN, wired: false });
    expect((await unwired.web.request('/operator/summary', { headers: AUTH })).status).toBe(404);
    expect((await unwired.web.request('/operator/bindings', { headers: AUTH })).status).toBe(200);
  });

  it('keeps the binding fields on /operator/bindings and adds the activity, counts only', async () => {
    const { h, web } = app({ operatorToken: OPERATOR_TOKEN });
    const session = await ready(h);
    await seed(h.store, session.bindingId);
    const res = await web.request('/operator/bindings', { headers: AUTH });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.states).toEqual({ setup: 0, ready: 1, needs_attention: 0, disconnected: 0 });
    expect(body.reasons).toEqual({});
    expect(body.bindings).toEqual([{ id: session.bindingId, state: 'ready', reason: null }]);
    expect(body.process).toMatchObject({ commit: 'b8c5f3b' });
    expect(body.supervisor).toEqual({ loops: 1, holders: 0 });
    expect(body.texts.failed).toEqual({ total: 3, by_outcome: { nomi_quota: 2, other: 1 } });
    expect(body.replies).toMatchObject({ sent: 3, pending: 1, unknown: 1 });
    expect(body.calls.states.declined).toEqual({ total: 1, by_outcome: { not_owner: 1 } });
    expectNothingPrivate(text);
  });

  it('answers /operator/summary in short form without binding ids', async () => {
    const { h, web } = app({ operatorToken: OPERATOR_TOKEN });
    const session = await ready(h);
    await seed(h.store, session.bindingId);
    const res = await web.request('/operator/summary', { headers: AUTH });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      commit: 'b8c5f3b', loops: 1, holders: 0,
      bindings: { setup: 0, ready: 1, needs_attention: 0, disconnected: 0 },
      attention: {},
      texts_24h: { total: 13, open: 2, replied: 3, uncertain: 2, reply_unknown: 1, failed: 3, expired: 1, skipped: 1 },
      replies_24h: { sent: 3, pending: 1, unknown: 1 },
      calls_24h: {
        total: 4, capped: false, states: { ended: 2, failed: 1, declined: 1 },
        median: { greeting_ms: 1000, first_audio_p50_ms: 1400, nomi_p50_ms: 1100, turns: 2 },
        max: { greeting_ms: 3000, first_audio_p50_ms: 1600, nomi_p50_ms: 1300, turns: 4 },
      },
    });
    expect(typeof body.uptime_s).toBe('number');
    expect(text).not.toContain(session.bindingId);
    expectNothingPrivate(text);
  });

  it('builds the same short form from the parts', () => {
    const activity = {
      at: '2026-11-30T12:00:00.000Z', window_hours: 24, process: { uptime_s: 5, commit: null, node: 'v22' }, supervisor: null,
      texts: countTexts([]), replies: countReplies([]), calls: countCalls([], CALLS_CAP),
    };
    expect(compactSummary({ states: { setup: 0, ready: 0, needs_attention: 0, disconnected: 0 }, reasons: {} }, activity)).toEqual({
      at: '2026-11-30T12:00:00.000Z', commit: null, uptime_s: 5, loops: null, holders: null,
      bindings: { setup: 0, ready: 0, needs_attention: 0, disconnected: 0 }, attention: {},
      texts_24h: { total: 0, open: 0, replied: 0, uncertain: 0, reply_unknown: 0, failed: 0, expired: 0, skipped: 0 },
      replies_24h: { sent: 0, pending: 0, unknown: 0 },
      calls_24h: { total: 0, capped: false, states: {}, median: {}, max: {} },
    });
  });
});

describe('service wiring', () => {
  it('serves readiness and the supervisor counts over HTTP', async () => {
    const config = loadConfig({
      CONNECTOR_SEAL_KEY: randomBytes(32).toString('base64'), PUBLIC_ORIGIN: 'http://127.0.0.1:9', OPERATOR_TOKEN,
      CHERT_ORIGIN: 'http://127.0.0.1:9', NOMI_ORIGIN: 'http://127.0.0.1:9', CHERT_RELAY_ORIGIN: 'http://127.0.0.1:9',
    });
    const service = await startService(config, silent, { store: new MemoryStore(), port: 0 });
    try {
      const health = await fetch(`${service.url}/healthz`);
      expect(health.status).toBe(200);
      const readiness = await fetch(`${service.url}/readyz`);
      expect(readiness.status).toBe(200);
      expect(await readiness.json()).toEqual({ ok: true, store: 'ok' });
      const summary = await fetch(`${service.url}/operator/summary`, { headers: AUTH });
      expect(summary.status).toBe(200);
      expect(await summary.json()).toMatchObject({ loops: 0, holders: 0, bindings: { ready: 0 }, texts_24h: { total: 0 } });
      expect((await fetch(`${service.url}/operator/summary`)).status).toBe(404);
    } finally {
      await service.stop();
    }
  });
});
