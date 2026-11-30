import { describe, expect, it } from 'vitest';
import { createHmac, randomBytes } from 'node:crypto';
import { ChertControl, ChertError, last4, normalizePhone } from '../src/chert/control.js';
import { loadConfig } from '../src/config.js';
import { Companion, Companions } from '../src/core/companion.js';
import { createLogger, redact } from '../src/log.js';
import { Sealer, SealError, fieldAad } from '../src/seal.js';

describe('sealing', () => {
  const key1 = randomBytes(32), key2 = randomBytes(32);

  it('round-trips and refuses the wrong field, binding or key', () => {
    const sealer = new Sealer(new Map([[1, key1]]));
    const sealed = sealer.seal('ftk_secret', fieldAad('b1', 'chert_api_key'));
    expect(sealed).not.toContain('ftk_secret');
    expect(sealer.open(sealed, fieldAad('b1', 'chert_api_key'))).toBe('ftk_secret');
    expect(() => sealer.open(sealed, fieldAad('b1', 'nomi_api_key'))).toThrow(SealError);
    expect(() => sealer.open(sealed, fieldAad('b2', 'chert_api_key'))).toThrow(SealError);
    expect(() => new Sealer(new Map([[1, key2]])).open(sealed, fieldAad('b1', 'chert_api_key'))).toThrow(SealError);
    // Flip a character of the authentication tag (the third part): every character there carries full bits.
    const parts = sealed.split('.');
    parts[2] = (parts[2]![0] === 'A' ? 'B' : 'A') + parts[2]!.slice(1);
    expect(() => sealer.open(parts.join('.'), fieldAad('b1', 'chert_api_key'))).toThrow(SealError);
  });

  it('opens values of an older key and reports them stale for resealing', () => {
    const old = new Sealer(new Map([[1, key1]])).seal('value', 'aad');
    const rotated = new Sealer(new Map([[1, key1], [2, key2]]));
    expect(rotated.open(old, 'aad')).toBe('value');
    expect(rotated.stale(old)).toBe(true);
    expect(rotated.stale(rotated.seal('value', 'aad'))).toBe(false);
  });

  it('keeps setup cookies, form tokens and pairing digests valid when a new current key is added', () => {
    const before = new Sealer(new Map([[1, key1]]));
    const rotated = new Sealer(new Map([[1, key1], [2, key2]]));
    const cookie = (sealer: Sealer) => createHmac('sha256', sealer.signingKey()).update('nomi-setup-session\u0000id').digest('base64url');
    expect(cookie(rotated)).toBe(cookie(before));
    expect(rotated.digest('ABC234', 'pairing')).toBe(before.digest('ABC234', 'pairing'));
    // Rotation seals with the new key, while signing stays on the lowest configured version.
    expect(rotated.seal('value', 'aad').startsWith('v2.')).toBe(true);
  });

  it('signs with a separate session key when one is set, through every seal key rotation', () => {
    const session = randomBytes(32);
    const first = new Sealer(new Map([[1, key1]]), session);
    const later = new Sealer(new Map([[2, key2]]), session);
    expect(later.signingKey().equals(first.signingKey())).toBe(true);
    expect(later.digest('ABC234', 'pairing')).toBe(first.digest('ABC234', 'pairing'));
    expect(first.signingKey().equals(new Sealer(new Map([[1, key1]])).signingKey())).toBe(false);
    expect(() => new Sealer(new Map([[1, key1]]), Buffer.alloc(16))).toThrow(/32 bytes/);
  });
});

describe('logs', () => {
  it('drop sensitive fields and mask credential-shaped values', () => {
    const out = redact({
      binding_id: '0f6c8a52-6a2b-4c55-9d3e-2b1f7c9a4e11', token: 'ftu_x', text: 'hello', owner_phone: '+15551234567',
      detail: 'key ftk_abcdefghijk and 0f6c8a52-6a2b-4c55-9d3e-2b1f7c9a4e11 and eyJhbGciOiJIUzI1NiJ9 and sk-abcdefghij', ms: 12,
    });
    expect(out).toEqual({ binding_id: '0f6c8a52-6a2b-4c55-9d3e-2b1f7c9a4e11', detail: 'key [redacted] and [redacted] and [redacted] and [redacted]', ms: 12 });
  });

  it('write one JSON object per line', () => {
    const lines: string[] = [];
    createLogger(line => lines.push(line)).info('event_name', { call_id: 'c1', reply: 'never' });
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'info', event: 'event_name', call_id: 'c1' });
    expect(lines[0]).not.toContain('never');
  });
});

describe('config', () => {
  const base = { CONNECTOR_SEAL_KEY: randomBytes(32).toString('base64') };
  it('needs a seal key and reads defaults', () => {
    expect(() => loadConfig({})).toThrow(/CONNECTOR_SEAL_KEY/);
    const config = loadConfig(base);
    expect(config.chertOrigin).toBe('https://app.trychert.com');
    expect(config.livekit).toBeUndefined();
    expect(config.sealKeys.size).toBe(1);
  });
  it('keeps older keys for opening and refuses a non-wss LiveKit address', () => {
    const config = loadConfig({ ...base, CONNECTOR_SEAL_KEY_VERSION: '2', CONNECTOR_SEAL_KEY_V1: randomBytes(32).toString('base64') });
    expect([...config.sealKeys.keys()].sort()).toEqual([1, 2]);
    expect(() => loadConfig({ ...base, LIVEKIT_URL: 'https://x', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' })).toThrow(/wss/);
  });
  it('reads an optional session key of 32 bytes', () => {
    expect(loadConfig(base).sessionKey).toBeUndefined();
    const key = randomBytes(32);
    expect(loadConfig({ ...base, CONNECTOR_SESSION_KEY: key.toString('base64') }).sessionKey?.equals(key)).toBe(true);
    expect(() => loadConfig({ ...base, CONNECTOR_SESSION_KEY: randomBytes(16).toString('base64') })).toThrow(/CONNECTOR_SESSION_KEY/);
  });
});

describe('phones', () => {
  it('normalizes E.164 numbers and reads the last four digits of a masked recipient', () => {
    expect(normalizePhone('+1 (555) 123-4567')).toBe('+15551234567');
    expect(normalizePhone('5551234567')).toBeNull();
    expect(normalizePhone('+0123')).toBeNull();
    expect(last4('•••4567')).toBe('4567');
    expect(last4('+15551234567')).toBe('4567');
    expect(last4('•••')).toBeNull();
  });
});

describe('companion queue', () => {
  it('runs one Nomi request at a time in order, and survives a failed task', async () => {
    const companion = new Companion('b1');
    const order: string[] = [];
    let active = 0, peak = 0;
    const task = (name: string, fail = false) => companion.run(async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      order.push(name); active -= 1;
      if (fail) throw new Error('boom');
      return name;
    });
    const results = await Promise.allSettled([task('a'), task('b', true), task('c')]);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(peak).toBe(1);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(companion.busy).toBe(false);
  });

  it('releases an idle companion only, never one with a call or a waiting task', async () => {
    const companions = new Companions();
    const first = companions.get('b1');
    expect(companions.release('b1')).toBe(true);
    expect(companions.get('b1')).not.toBe(first);
    const calling = companions.get('b1');
    calling.beginCall('call-1');
    expect(companions.release('b1')).toBe(false);
    calling.endCall('call-1');
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const task = calling.run(() => gate);
    expect(companions.release('b1')).toBe(false);
    finish();
    await task;
    await new Promise(resolve => setImmediate(resolve));
    expect(companions.release('b1')).toBe(true);
    expect(companions.release('unknown')).toBe(true);
  });

  it('gives the companion to one call at a time and ignores a late end of an old call', () => {
    const companion = new Companion('b1');
    let ended = 0;
    companion.onCallEnded(() => { ended += 1; });
    expect(companion.beginCall('c1')).toBe(true);
    expect(companion.beginCall('c2')).toBe(false);
    companion.endCall('c0');
    expect(companion.activeCall).toBe('c1');
    companion.endCall('c1');
    expect(companion.activeCall).toBeNull();
    expect(ended).toBe(1);
  });
});

describe('Chert control client', () => {
  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const fakeFetch = (handler: (url: string, init: RequestInit) => Response) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => { calls.push({ url: String(input), init }); return handler(String(input), init); }) as typeof fetch;
    return { calls, control: new ChertControl('https://app.trychert.com', fetchImpl) };
  };
  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ data, request_id: 'r' }), { status });

  it('sends a shared message with the project, the API key and the idempotency key', async () => {
    const { control, calls } = fakeFetch(() => ok({ id: 'msg-1', state: 'pending' }));
    const sent = await control.sendSharedMessage('ftk_key', PROJECT, { lineId: 'line', recipient: '+15551234567', text: 'hi' }, 'key-1');
    expect(sent).toEqual({ id: 'msg-1', state: 'pending' });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('authorization')).toBe('Bearer ftk_key');
    expect(headers.get('x-chert-project-id')).toBe(PROJECT);
    expect(headers.get('idempotency-key')).toBe('key-1');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ line_id: 'line', recipient: '+15551234567', text: 'hi' });
  });

  it('maps refusals to kinds and keeps the server code', async () => {
    const { control } = fakeFetch(() => new Response(JSON.stringify({ error: { code: 'shared_reply_window_closed', message: 'x' } }), { status: 403 }));
    const error = await control.sendSharedMessage('ftk', PROJECT, { lineId: 'l', recipient: 'r', text: 't' }, 'k').catch(e => e) as ChertError;
    expect(error).toMatchObject({ kind: 'forbidden', code: 'shared_reply_window_closed', ambiguous: false });
    const lost = fakeFetch(() => { throw new TypeError('reset'); });
    expect(await lost.control.listSharedMessages('ftk', PROJECT).catch(e => e)).toMatchObject({ kind: 'network', ambiguous: true });
  });

  it('reads the shared message list and drops unreadable items', async () => {
    const { control } = fakeFetch(() => ok({ items: [
      { id: 'a', line_id: 'l', direction: 'inbound', state: 'received', masked_recipient: '•••4567', text: 'hi', created_at: '2026-11-30T10:00:00Z' },
      { nope: true },
    ] }));
    expect((await control.listSharedMessages('ftk', PROJECT)).map(m => m.id)).toEqual(['a']);
  });

  it('reports a body lost after Chert answered as an ambiguous network failure, not a raw error', async () => {
    const broken = new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')); } });
    const { control } = fakeFetch(() => new Response(broken, { status: 201 }));
    const error = await control.sendSharedMessage('ftk', PROJECT, { lineId: 'l', recipient: 'r', text: 't' }, 'k').catch(e => e);
    expect(error).toBeInstanceOf(ChertError);
    expect(error).toMatchObject({ kind: 'network', ambiguous: true });
  });

  it('refuses a sign-in page that is not on Chert', async () => {
    const { control } = fakeFetch(() => ok({
      device_code: `fdc_${'a'.repeat(43)}`, user_code: 'ABCD-EFGH', verification_url: 'https://evil.example/cli',
      verification_url_complete: 'https://evil.example/cli?code=ABCD-EFGH', expires_in: 1800, interval: 2,
    }));
    await expect(control.startLogin('Nomi connector')).rejects.toMatchObject({ code: 'login_origin_mismatch' });
  });

  it('reads a sign-in as pending, approved or expired', async () => {
    let step = 0;
    const { control } = fakeFetch(() => {
      step += 1;
      if (step === 1) return new Response(null, { status: 202 });
      if (step === 2) return ok({ status: 'approved', access_token: `ftu_${'b'.repeat(43)}`, project: { id: PROJECT, name: 'P' }, expires_in: 2592000 });
      return new Response(null, { status: 410 });
    });
    expect(await control.pollLogin('fdc')).toEqual({ status: 'pending' });
    expect(await control.pollLogin('fdc')).toMatchObject({ status: 'approved', projectId: PROJECT, expiresIn: 2592000 });
    expect(await control.pollLogin('fdc')).toEqual({ status: 'expired' });
  });

  it('reports bridge readiness only for a worker bridge_ready on an active call', async () => {
    const LINE = '22222222-2222-4222-8222-222222222222', CALL = '33333333-3333-4333-8333-333333333333';
    let status = 'ringing', events: unknown[] = [];
    const { control } = fakeFetch(() => ok({ id: CALL, project_id: PROJECT, line_id: LINE, status, facetime_call_events: events }));
    expect(await control.callReadiness('t', PROJECT, LINE, CALL)).toBe('waiting');
    status = 'active'; events = [{ event_type: 'bridge_ready', source: 'control_plane' }];
    expect(await control.callReadiness('t', PROJECT, LINE, CALL)).toBe('waiting');
    events = [{ event_type: 'bridge_ready', source: 'worker' }];
    expect(await control.callReadiness('t', PROJECT, LINE, CALL)).toBe('ready');
    status = 'ended';
    expect(await control.callReadiness('t', PROJECT, LINE, CALL)).toBe('terminal');
  });
});

describe('secrets sealed under an older key', () => {
  it('are sealed again on read, but a disconnect between the read and the write wins', async () => {
    const { MemoryStore } = await import('../src/store/memory.js');
    const { Secrets } = await import('../src/core/secrets.js');
    const oldKey = randomBytes(32), newKey = randomBytes(32);
    const store = new MemoryStore();
    const { id } = await store.createBinding();
    await new Secrets(store, new Sealer(new Map([[1, oldKey]]))).set(id, 'nomi_api_key', 'the-key');
    const rotated = new Sealer(new Map([[1, oldKey], [2, newKey]]));

    // Plain read after rotation: the value opens and is sealed again under the new key.
    expect(await new Secrets(store, rotated).get(id, 'nomi_api_key')).toBe('the-key');
    expect((await store.getSecret(id, 'nomi_api_key'))?.startsWith('v2.')).toBe(true);

    // A disconnect lands while a read of an old value is in flight: the value must stay gone.
    await new Secrets(store, new Sealer(new Map([[1, oldKey]]))).set(id, 'nomi_api_key', 'the-key');
    const racing = Object.create(store) as typeof store;
    racing.getSecret = async (b, n) => { const value = await store.getSecret(b, n); await store.clearSecrets(b); return value; };
    expect(await new Secrets(racing, rotated).get(id, 'nomi_api_key')).toBe('the-key');
    expect(await store.getSecret(id, 'nomi_api_key')).toBeUndefined();
  });
});
