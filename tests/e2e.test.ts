import { Secrets } from '../src/core/secrets.js';
import { Sealer } from '../src/seal.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { startService, type Service } from '../src/service.js';
import type { CallRooms, RoomGrant } from '../src/voice/room.js';
import type { VoiceCall, VoiceCallSpec, VoiceRunner } from '../src/voice/session.js';
import { FakeRelay, offer } from './helpers/relay.js';
import type { RelayScope as RelayScopeLike } from '../src/chert/protocol.js';

/**
 * The whole connector, wired as in production (service.ts), against fake Chert, relay and Nomi servers on 127.0.0.1:
 * setup through the web pages, pairing by text, a text answered by Nomi, and a FaceTime call accepted, greeted and
 * answered. Only LiveKit rooms and the speech session are fakes (they have their own live smoke test).
 */

const PROJECT = '11111111-1111-4111-8111-111111111111';
const LINE = '22222222-2222-4222-8222-222222222222';
const OWNER = '+15550001111';
const NOMI_KEY = '0f6c8a52-6a2b-4c55-9d3e-2b1f7c9a4e11';
const NOMI_ID = '7d3b1c4e-9a2f-4b6d-8e1c-5f0a2b3c4d5e';
const CHERT_KEY = `ftk_${'k'.repeat(64)}`;
const SCOPE: RelayScopeLike = {
  project_id: PROJECT, line_id: LINE, binding_id: '33333333-3333-4333-8333-333333333333', binding_epoch: 1,
  instance_id: '44444444-4444-4444-8444-444444444444', connection_generation: 1, session_mode: 'byor',
};

interface Fakes {
  chert: Server; nomi: Server; relay: FakeRelay;
  inbound: Array<Record<string, unknown>>;
  sent: Array<{ recipient: string; text: string; key: string }>;
  nomiAsked: string[];
  typing: string[];
  activated: Array<Record<string, unknown>>;
  logins: number;
}

const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });
const listen = (server: Server) => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

async function startFakes(): Promise<Fakes & { chertOrigin: string; nomiOrigin: string }> {
  const fakes = { inbound: [], sent: [], typing: [], nomiAsked: [], activated: [], logins: 0 } as unknown as Fakes;
  let chertOrigin = '';
  fakes.chert = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const body = req.method === 'POST' ? await readBody(req) : '';
    const auth = req.headers.authorization ?? '';
    const data = (value: unknown, status = 200) => json(res, status, { data: value, request_id: randomUUID() });
    if (url.pathname === '/api/v1/cli/logins') return data({
      device_code: `fdc_${'d'.repeat(43)}`, user_code: 'ABCD-EFGH', verification_url: `${chertOrigin}/cli`,
      verification_url_complete: `${chertOrigin}/cli?code=ABCD-EFGH`, expires_in: 1800, interval: 1,
    });
    if (url.pathname === '/api/v1/cli/logins/token') {
      fakes.logins += 1;
      if (fakes.logins === 1) { res.writeHead(202); return res.end(); }
      return data({ status: 'approved', access_token: `ftu_${'u'.repeat(43)}`, project: { id: PROJECT, name: 'Pilot' }, expires_in: 2_592_000 });
    }
    if (url.pathname === `/api/v1/chats/${PROJECT}/typing`) {
      expect(auth).toBe('Bearer messaging-secret');
      expect(req.headers['x-chert-project-id']).toBeUndefined();
      const input = JSON.parse(body) as { state: string };
      fakes.typing.push(input.state);
      return json(res, 200, { chat_id: PROJECT, state: input.state });
    }
    if (!auth.startsWith('Bearer ft')) return json(res, 401, { error: { code: 'unauthorized' } });
    if (url.pathname === '/api/v1/cli/whoami') return data({ role: 'owner', project: { id: PROJECT, name: 'Pilot' } });
    if (url.pathname === '/api/v1/allowance') return data({ shared: true, plan: 'trial', minutes_left: 10, trial_minutes_left: 10 });
    if (url.pathname === '/api/v1/lines') return data({ items: [{
      id: LINE, display_name: 'Pilot line', phone_number: '+15557770000', status: 'available', inbound_policy: 'customer_decides',
      default_assistant_id: null, current_call_id: null, assignment_generation: 7,
    }] });
    if (url.pathname === '/api/v1/connectors' && req.method === 'GET') return data([]);
    if (url.pathname === '/api/v1/connectors') {
      const input = JSON.parse(body) as Record<string, unknown>;
      if (input.action === 'enroll') return data({ scope: SCOPE, state: 'standby', credentials: { connection: `ftc_${'c'.repeat(43)}`, recovery: `ftc_${'r'.repeat(43)}` } });
      fakes.activated.push(input);
      return data({});
    }
    if (url.pathname === '/api/v1/shared-messages' && req.method === 'GET') return data({ items: [...fakes.inbound].reverse() });
    if (url.pathname === '/api/v1/shared-messages') {
      const input = JSON.parse(body) as { recipient: string; text: string };
      fakes.sent.push({ recipient: input.recipient, text: input.text, key: String(req.headers['idempotency-key']) });
      return data({ id: randomUUID(), state: 'pending' });
    }
    const call = /^\/api\/v1\/calls\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (call) return data({ id: call[1], project_id: PROJECT, line_id: LINE, status: 'active', facetime_call_events: [{ event_type: 'bridge_ready', source: 'worker' }] });
    json(res, 404, { error: { code: 'not_found' } });
  });
  chertOrigin = await listen(fakes.chert);
  fakes.nomi = createServer(async (req, res) => {
    if (req.headers.authorization !== NOMI_KEY) return json(res, 401, { error: { type: 'Unauthorized' } });
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/v1/nomis') return json(res, 200, { nomis: [{ uuid: NOMI_ID, name: 'Mia', gender: 'Female', relationshipType: 'Friend' }] });
    if (url.pathname === `/v1/nomis/${NOMI_ID}/avatar`) return json(res, 404, { error: { type: 'NotFound' } });
    if (url.pathname === `/v1/nomis/${NOMI_ID}/chat`) {
      const { messageText } = JSON.parse(await readBody(req)) as { messageText: string };
      fakes.nomiAsked.push(messageText);
      return json(res, 200, { sentMessage: { uuid: randomUUID(), text: messageText, sent: '' }, replyMessage: { uuid: randomUUID(), text: `Mia heard: ${messageText}`, sent: '' } });
    }
    json(res, 404, { error: { type: 'NotFound' } });
  });
  const nomiOrigin = await listen(fakes.nomi);
  fakes.relay = await FakeRelay.start();
  return { ...fakes, chertOrigin, nomiOrigin };
}

class FakeRooms implements CallRooms {
  readonly livekitUrl = 'wss://livekit.example.test';
  readonly created: string[] = [];
  readonly deleted: string[] = [];
  async createRoom(callId: string): Promise<string> { const name = `nomi-${callId.toLowerCase()}`; this.created.push(name); return name; }
  async agentGrant(room: string, expires: number): Promise<RoomGrant> { return { identity: `nomi-agent-${room}`, token: 'agent-token', expiresAt: Math.min(expires, Date.now() + 7_000_000) }; }
  async bridgeGrant(_room: string, callId: string, expires: number): Promise<RoomGrant> { return { identity: `chert-bridge-${callId}`, token: 'bridge-token', expiresAt: Math.min(expires, Date.now() + 7_000_000) }; }
  async deleteRoom(room: string): Promise<void> { this.deleted.push(room); }
}

class FakeVoice implements VoiceRunner {
  readonly calls: Array<{ spec: VoiceCallSpec; greeted: number; end(reason: string): void }> = [];
  async prewarm(): Promise<void> {}
  start(spec: VoiceCallSpec): VoiceCall {
    let finish!: (reason: string) => void;
    const ended = new Promise<string>(resolve => { finish = resolve; });
    const entry = { spec, greeted: 0, end: (reason: string) => finish(reason) };
    this.calls.push(entry);
    return {
      joined: Promise.resolve(), ended,
      greet: () => { entry.greeted += 1; },
      notice: () => {},
      bridgeSeen: () => true,
      metrics: () => ({ turns: 1 }),
      end: async reason => finish(reason),
    };
  }
}

async function eventually(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`${label} not met in time`);
}

describe('the whole connector, end to end', () => {
  let fakes: Awaited<ReturnType<typeof startFakes>>;
  let service: Service;
  const rooms = new FakeRooms();
  const voice = new FakeVoice();
  const logs: string[] = [];
  let cookie = '';
  let origin = '';
  let secrets: Secrets;

  beforeAll(async () => {
    fakes = await startFakes();
    const probe = createServer();
    const port = await new Promise<number>(resolve => probe.listen(0, '127.0.0.1', () => resolve((probe.address() as AddressInfo).port)));
    await new Promise(resolve => probe.close(resolve));
    origin = `http://127.0.0.1:${port}`;
    const config = loadConfig({
      CONNECTOR_SEAL_KEY: randomBytes(32).toString('base64'), PUBLIC_ORIGIN: origin, CHERT_ORIGIN: fakes.chertOrigin,
      CHERT_MESSAGING_ORIGIN: fakes.chertOrigin, NOMI_ORIGIN: fakes.nomiOrigin, CHERT_RELAY_ORIGIN: fakes.relay.origin, POLL_INTERVAL_MS: '500',
      LIVEKIT_URL: 'wss://livekit.example.test', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', OPENAI_API_KEY: 'o',
    });
    service = await startService(config, createLogger(line => logs.push(line)), { rooms, voice, port });
    secrets = new Secrets(service.store, new Sealer(config.sealKeys, config.sessionKey));
  }, 30_000);

  afterAll(async () => {
    await service?.stop();
    await fakes?.relay.close();
    fakes?.chert.close();
    fakes?.nomi.close();
  });

  async function page(): Promise<{ html: string; csrf: string }> {
    const res = await fetch(`${origin}/`, { headers: { cookie } });
    keep(res);
    const html = await res.text();
    return { html, csrf: /<meta name="csrf-token" content="([^"]*)">/.exec(html)?.[1] ?? '' };
  }
  function keep(res: Response) {
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
  }
  async function post(path: string, form: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const { csrf } = await page();
    const res = await fetch(`${origin}${path}`, {
      method: 'POST', headers: { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    keep(res);
    return await res.json() as Record<string, unknown>;
  }
  async function status(): Promise<Record<string, unknown>> {
    const res = await fetch(`${origin}/setup/status.json`, { headers: { cookie } });
    keep(res);
    return await res.json() as Record<string, unknown>;
  }

  it('sets up through the pages, pairs by text, and answers a text through Nomi', async () => {
    expect(await post('/setup/start')).toMatchObject({ ok: true });
    await eventually(async () => (await status()).step === 'chert_key', 8000, 'signed in');
    expect(await post('/setup/chert-key', { key: CHERT_KEY })).toMatchObject({ ok: true });
    expect(await post('/setup/nomi-key', { key: NOMI_KEY })).toMatchObject({ ok: true });
    expect((await page()).html).toContain('Mia');
    expect(await post('/setup/nomi', { nomiId: NOMI_ID })).toMatchObject({ ok: true });
    const pairing = await post('/setup/phone', { phone: OWNER });
    expect(pairing).toMatchObject({ ok: true, last4: '1111' });
    fakes.inbound.push({ id: 'pair-1', line_id: LINE, direction: 'inbound', state: 'received', masked_recipient: '•••1111', text: String(pairing.code), created_at: new Date().toISOString() });
    await eventually(async () => (await status()).step === 'status', 8000, 'paired');
    expect(await status()).toMatchObject({ state: 'ready', calls: 'on' });
    expect(fakes.sent.map(s => s.text).join('\n')).toMatch(/Paired with Mia/);
    expect(fakes.activated[0]).toMatchObject({ action: 'activate', expected_binding_id: null, assignment_generation: 7 });
    expect(fakes.nomiAsked).toEqual([]);

    const [pairedBinding] = await service.store.listBindings(['ready']);
    await secrets.set(pairedBinding!.id, 'chert_typing', JSON.stringify({ projectId: PROJECT, lineId: LINE, ownerPhone: OWNER, chatId: PROJECT, signingSecret: 'messaging-secret' }));

    fakes.inbound.push({ id: 'text-1', line_id: LINE, direction: 'inbound', state: 'received', masked_recipient: '•••1111', text: 'I adopted a cat named Pepper', created_at: new Date(Date.now() + 1000).toISOString() });
    await eventually(() => fakes.sent.some(s => s.text === 'Mia heard: I adopted a cat named Pepper'), 8000, `text answered (sent ${JSON.stringify(fakes.sent.map(s => s.text.slice(0, 30)))}, asked ${fakes.nomiAsked.length})`);
    expect(fakes.nomiAsked).toEqual(['I adopted a cat named Pepper']);
    const reply = fakes.sent.find(s => s.text.startsWith('Mia heard'))!;
    expect(reply.recipient).toBe(OWNER);
    expect(fakes.typing).toEqual(['typing', 'stopped']);
    expect(reply.key).toMatch(/^nomi-reply-[0-9a-f-]{36}-text-1$/);
  }, 30_000);

  it('holds the line, accepts the owner\'s call, greets on bridge_ready, and answers a spoken turn through the same Nomi', async () => {
    await fakes.relay.until(() => fakes.relay.connections.length > 0, 8000);
    const connection = fakes.relay.latest();
    expect(connection.authorization).toMatch(/^Bearer ftc_/);
    fakes.relay.welcome(connection, { ...SCOPE, connection_generation: 2 });
    connection.socket.ping('chert-authority-v1');
    const incoming = offer({ ...SCOPE, connection_generation: 2 }, { from: { type: 'phone_number', value: OWNER } });
    fakes.relay.send(connection, incoming);
    const decision = await fakes.relay.frame(connection, f => f.type === 'call.decision');
    expect(decision).toMatchObject({ action: 'accept', call_id: incoming.call_id, livekit_url: 'wss://livekit.example.test', participant_token: 'bridge-token' });
    await eventually(() => voice.calls[0]?.greeted === 1);
    const answer = await voice.calls[0]!.spec.reply('What is my cat called?');
    expect(answer).toBe('Mia heard: What is my cat called?');

    const stranger = offer({ ...SCOPE, connection_generation: 2 }, { from: { type: 'phone_number', value: '+15550002222' } });
    fakes.relay.send(connection, stranger);
    expect(await fakes.relay.frame(connection, f => f.type === 'call.decision' && f.call_id === stranger.call_id)).toMatchObject({ action: 'decline', reason: 'forbidden' });

    voice.calls[0]!.end('bridge_left');
    await eventually(() => rooms.deleted.includes(rooms.created[0]!));
  }, 30_000);

  it('keeps answering texts when another session takes the line for calls, and shows why calls are off', async () => {
    fakes.relay.refuseWith = 401;
    fakes.relay.latest().socket.terminate();
    const [binding] = await service.store.listBindings(['ready', 'needs_attention']);
    await eventually(async () => (await service.store.getBinding(binding!.id))?.reason === 'line_taken', 10_000, 'line taken recorded');
    expect((await service.store.getBinding(binding!.id))?.state).toBe('ready');
    fakes.inbound.push({ id: 'text-2', line_id: LINE, direction: 'inbound', state: 'received', masked_recipient: '•••1111', text: 'Still there?', created_at: new Date(Date.now() + 2000).toISOString() });
    await eventually(() => fakes.sent.some(s => s.text === 'Mia heard: Still there?'), 10_000, 'text answered after line taken');
    expect(await status()).toMatchObject({ state: 'ready' });
  }, 30_000);

  it('never logs a credential, phone number or any words', () => {
    const all = logs.join('\n');
    expect(all).not.toMatch(/ftu_|ftc_|ftk_|eyJ|sk-/);
    expect(all).not.toContain('5550001111');
    expect(all).not.toContain(NOMI_KEY);
    expect(all).not.toMatch(/Pepper|cat called|Mia heard/);
  });
});
