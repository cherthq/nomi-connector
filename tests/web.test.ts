import { describe, expect, it } from 'vitest';
import { SAY, TRIAL_POLL_MS, TRIAL_SAY, type SetupView } from '../src/core/setup.js';
import type { AttentionReason } from '../src/store/types.js';
import { ASSET_CACHE, LOGO, PREVIEW_IMAGE } from '../src/web/assets.js';
import { START_LIMITED } from '../src/web/app.js';
import { StartLimiter } from '../src/web/limit.js';
import { renderNotFound, renderPage } from '../src/web/pages.js';
import {
  CHERT_ORIGIN, CREDENTIAL_PATTERN, harness, type Harness, LINE, LINE_NUMBER, NOMI_A, NOMI_KEY, OWNER_PHONE, PROJECT, ready, TOKENS,
} from './helpers/setup-fakes.js';

const OWNER_MASK = '•••0100';
const OPERATOR_TOKEN = 'operator-token-for-tests-0123456789abcdef';

/** A browser in front of the app: keeps the cookie and the page's form token, and every body it saw. */
class Browser {
  cookie: string | undefined;
  csrf = '';
  readonly seen: string[] = [];

  constructor(private readonly h: Harness, private readonly origin = h.config.publicOrigin) {}

  private remember(res: Response, text: string): void {
    this.seen.push(text);
    const set = res.headers.get('set-cookie');
    if (set) {
      this.seen.push(set);
      const pair = set.split(';')[0]!;
      const eq = pair.indexOf('=');
      this.cookie = /max-age=0(;|$)/i.test(set) || eq === pair.length - 1 ? undefined : pair;
    }
    const meta = /<meta name="csrf-token" content="([^"]*)">/.exec(text);
    if (meta) this.csrf = meta[1]!;
  }

  async get(path: string) {
    const res = await this.h.app.request(path, { headers: this.cookie ? { cookie: this.cookie } : {} });
    const text = await res.text();
    this.remember(res, text);
    return { res, text };
  }

  async post(path: string, form: Record<string, string> = {}, override: { origin?: string | null; csrf?: string | null; body?: string } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    const origin = override.origin === undefined ? this.origin : override.origin;
    if (origin !== null) headers.origin = origin;
    const csrf = override.csrf === undefined ? this.csrf : override.csrf;
    if (csrf) headers['x-csrf-token'] = csrf;
    if (this.cookie) headers.cookie = this.cookie;
    const res = await this.h.app.request(path, { method: 'POST', headers, body: override.body ?? new URLSearchParams(form).toString() });
    const text = await res.text();
    this.remember(res, text);
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { res, text, json };
  }
}

/** Takes out the random per-page values (form token, nonces) so the credential scan is deterministic. */
const scrub = (text: string) => text.replace(/content="[A-Za-z0-9_-]{43}"/g, 'content=""').replace(/nonce="[^"]*"/g, 'nonce=""')
  .replace(/nomi_setup=[^;]*/g, 'nomi_setup=');

function expectNoSecrets(texts: string[], extra: string[] = []): void {
  for (const text of texts) {
    expect(scrub(text)).not.toMatch(CREDENTIAL_PATTERN);
    for (const secret of [NOMI_KEY, OWNER_PHONE, '4155550100', TOKENS.login, TOKENS.apiKey, TOKENS.connection, TOKENS.recovery, TOKENS.device, ...extra]) {
      expect(text).not.toContain(secret);
    }
  }
}

/** Proves the paired phone for the browser's session: a code from the page, texted from the owner phone. */
async function confirmOverHttp(h: Harness, b: Browser, bindingId: string): Promise<string> {
  const answer = (await b.post('/setup/confirm-code')).json;
  expect(answer).toMatchObject({ ok: true, last4: '0100', minutes: 15 });
  expect(await h.setup.tryConfirm(bindingId, { id: `confirm-${answer.code}`, text: answer.code, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(true);
  return answer.code;
}

async function signInOverHttp(h: Harness, b: Browser, next = 'chert_key'): Promise<void> {
  expect((await b.post('/setup/start')).res.status).toBe(200);
  await b.get('/');
  h.chert.login = 'approved';
  expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe(next);
  await b.get('/');
}

describe('setup over HTTP', () => {
  it('publishes a public preview image and favicon using the configured origin, never request headers', async () => {
    const h = harness({ voice: true, publicOrigin: 'https://connector.example.com' });
    const res = await h.app.request('/', { headers: {
      host: 'attacker.example', 'x-forwarded-host': 'attacker.example', 'x-forwarded-proto': 'http',
    } });
    const html = await res.text();
    expect(html).toContain('<meta property="og:title" content="Text and call your Nomi">');
    expect(html).toContain('<meta property="og:url" content="https://connector.example.com/">');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    const image = /<meta property="og:image" content="([^"]+)">/.exec(html)?.[1];
    expect(image).toMatch(/^https:\/\/connector\.example\.com\/assets\/nomi-preview\.png\?v=[0-9a-f]{12}$/);
    expect(html).toContain(`<meta name="twitter:image" content="${image}">`);
    expect(html).toContain(`<link rel="icon" type="image/png" href="${new URL(image!).pathname}${new URL(image!).search}">`);
    expect(html).not.toContain('attacker.example');
    const picture = await h.app.request(new URL(image!).pathname + new URL(image!).search);
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect(picture.headers.get('cache-control')).toBe(ASSET_CACHE);
    expect(picture.headers.has('set-cookie')).toBe(false);
    const bytes = Buffer.from(await picture.arrayBuffer());
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(bytes.readUInt32BE(16)).toBe(894);
    expect(bytes.readUInt32BE(20)).toBe(644);
    expect(html).toContain('<meta property="og:image:width" content="894">');
    expect(html).toContain('<meta property="og:image:height" content="644">');
  });

  it('shows a server failure as its own page, not as Not found, and reveals nothing about it', async () => {
    const h = harness();
    h.setup.view = async () => { throw new Error('store unreachable at 10.0.0.1'); };
    const res = await h.app.request('/');
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('<h1>Something went wrong</h1>');
    expect(html).toContain('<title>Something went wrong</title>');
    expect(html).not.toContain('Not found');
    expect(html).not.toContain('10.0.0.1');
  });

  it('walks every step to a ready status page and a disconnect, and never shows a secret', async () => {
    const h = harness({ voice: true });
    const b = new Browser(h);
    let page = await b.get('/');
    expect(page.res.status).toBe(200);
    expect(page.text).toContain('Sign in with Chert');
    expect(page.text).toContain('data-step="start"');

    expect((await b.post('/setup/start')).json).toEqual({ ok: true });
    page = await b.get('/');
    expect(page.text).toContain('data-step="signin"');
    expect(page.text).toContain('ABCD-EFGH');
    expect(page.text).toContain('href="https://app.trychert.com/cli/login?code=ABCD-EFGH"');
    expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe('signin');

    h.chert.login = 'approved';
    h.advance(5000);
    expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe('chert_key');
    page = await b.get('/');
    expect(page.text).toContain('Developer page');
    expect(page.text).toContain('Create API key');

    expect((await b.post('/setup/chert-key', { key: 'nope' })).json).toEqual({ ok: false, error: SAY.chertKeyFormat });
    expect((await b.post('/setup/chert-key', { key: TOKENS.apiKey })).json).toEqual({ ok: true });
    page = await b.get('/');
    expect(page.text).toContain('Profile, then Integrations');

    expect((await b.post('/setup/nomi-key', { key: NOMI_KEY })).json).toEqual({ ok: true });
    page = await b.get('/');
    expect(page.text).toContain('data-step="choose"');
    expect(page.text).toContain('Ava');
    expect(page.text).toContain(`src="/avatar/${NOMI_A}"`);
    const avatar = await h.app.request(`/avatar/${NOMI_A}`, { headers: { cookie: b.cookie! } });
    expect(avatar.status).toBe(200);
    expect(avatar.headers.get('content-type')).toBe('image/webp');
    expect([...avatar.headers.values()].join(' ')).not.toContain(NOMI_KEY);

    expect((await b.post('/setup/nomi', { nomiId: NOMI_A, voiceChoice: 'ash' })).json).toEqual({ ok: true });
    page = await b.get('/');
    expect(page.text).toContain('data-step="phone"');
    expect(page.text).toContain('Before you pair: costs and limits');
    expect(page.text).toContain('Chert: free trial, 25 FaceTime minutes left, until 14 December 2026.');
    expect(page.text).toContain('within 24 hours of the last text from your phone');

    const pairing = await b.post('/setup/phone', { phone: '+1 415 555 0100' });
    expect(pairing.json).toMatchObject({ ok: true, minutes: 15, last4: '0100' });
    expect(pairing.json.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe('pair');
    page = await b.get('/');
    expect(page.text).toContain('data-poll="3000"');
    expect(page.text).not.toContain(pairing.json.code);

    const [binding] = await h.store.listBindings(['setup']);
    expect(await h.setup.tryPair(binding!.id, { id: 'in-1', text: pairing.json.code, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(true);
    expect(JSON.parse((await b.get('/setup/status.json')).text)).toEqual({ step: 'status', state: 'ready', reason: null, calls: 'on' });
    page = await b.get('/');
    expect(page.text).toContain('Ready');
    expect(page.text).toContain(`href="sms:${LINE_NUMBER}"`);
    expect(page.text).toContain(`href="facetime-audio:${LINE_NUMBER}"`);
    expect(page.text).toContain('Ending in 0100');
    expect(page.text).toContain('value="ash" selected');
    expect((await b.post('/setup/voice', { voiceChoice: 'alloy' }, { csrf: 'wrong' })).res.status).toBe(403);
    expect((await b.post('/setup/voice', { voiceChoice: 'unlisted' })).res.status).toBe(422);
    expect((await b.post('/setup/voice', { voiceChoice: 'alloy' })).res.status).toBe(200);
    expect((await h.store.getBinding(binding!.id))!.voiceChoice).toBe('alloy');
    expect(page.text).toContain('Costs and limits');
    expect(page.text).toContain('Conversations already saved in Nomi stay in Nomi.');

    expect((await b.post('/disconnect')).json).toEqual({ ok: true });
    page = await b.get('/');
    expect(page.text).toContain('data-step="disconnected"');
    expect(page.text).toContain('Conversations already saved in Nomi stay in Nomi.');

    expectNoSecrets(b.seen);
    expectNoSecrets(h.logs);
  });

  it('shows no call button without voice, and says texts only', async () => {
    const h = harness();
    const b = new Browser(h);
    await ready(h);
    // Signing in again over HTTP reaches the ready binding of the project.
    await signInOverHttp(h, b, 'status');
    const page = await b.get('/');
    expect(page.text).toContain('data-step="status"');
    expect(page.text).toContain(`href="sms:${LINE_NUMBER}"`);
    expect(page.text).not.toContain('facetime-audio:');
    expect(page.text).not.toContain('FaceTime');
  });

  it('tells the person how to fix each attention reason', async () => {
    const h = harness({ voice: true });
    const session = await ready(h);
    const b = new Browser(h);
    await signInOverHttp(h, b, 'status');
    await confirmOverHttp(h, b, session.bindingId);
    const cases: Array<[Parameters<typeof h.store.updateBinding>[1], string[]]> = [
      [{ state: 'needs_attention', reason: 'nomi_key_invalid' }, ['Reconnect Nomi', 'data-post="/setup/nomi-key"']],
      [{ state: 'needs_attention', reason: 'chert_key_invalid' }, ['Add a new Chert API key', 'data-post="/setup/chert-key"']],
      [{ state: 'needs_attention', reason: 'chert_login_expired', chertLoginExpiresAt: new Date('2026-11-20T00:00:00Z') },
        ['Your Chert sign-in ended on 20 November 2026', 'Sign in again to turn your Nomi back on']],
      [{ state: 'ready', reason: 'line_taken' }, ['Another session holds calls', 'Texts still work', 'data-post="/setup/recheck"', 'Held by another session on this line']],
      [{ state: 'ready', reason: 'line_unavailable' }, ['not available for calls right now', 'data-post="/setup/recheck"']],
      [{ state: 'needs_attention', reason: 'nomi_missing' }, ['Choose your Nomi again', 'name="nomiId"', 'Ava']],
    ];
    for (const [patch, expected] of cases) {
      await h.store.updateBinding(session.bindingId, patch);
      const page = await b.get('/');
      for (const text of expected) expect(page.text).toContain(text);
      if (patch.reason === 'line_taken' || patch.reason === 'line_unavailable') expect(page.text).not.toContain('facetime-audio:');
    }
    expectNoSecrets(b.seen);
  });
});

describe('signing in again to a paired binding over HTTP', () => {
  it('shows the status with a code to text, and no key or Nomi change, until the phone is confirmed', async () => {
    const h = harness({ voice: true });
    const session = await ready(h);
    const b = new Browser(h);
    await signInOverHttp(h, b, 'status');
    let page = await b.get('/');
    expect(page.text).toContain('data-step="status"');
    expect(page.text).toContain('data-limited="1"');
    expect(page.text).toContain('Confirm it is you');
    expect(page.text).toContain('data-post="/setup/confirm-code"');
    expect(page.text).toContain('data-post="/disconnect"');
    expect(page.text).toContain('Sign in with Chert again');
    expect(page.text).toContain(`href="sms:${LINE_NUMBER}"`);
    expect(page.text).not.toContain('data-post="/setup/nomi-key"');
    expect(page.text).not.toContain('data-post="/setup/chert-key"');
    expect(page.text).toContain('data-poll="0"');
    expect(JSON.parse((await b.get('/setup/status.json')).text)).toEqual({ step: 'status', state: 'ready', reason: null, calls: 'on', limited: true });

    const refused = await b.post('/setup/nomi-key', { key: NOMI_KEY });
    expect(refused.res.status).toBe(403);
    expect(refused.json).toEqual({ ok: false, error: SAY.phoneUnproven });
    expect((await b.post('/setup/chert-key', { key: TOKENS.apiKey })).res.status).toBe(403);

    // A Nomi that went missing: the reason shows, the picker does not, and the Nomi account is not asked.
    await h.store.updateBinding(session.bindingId, { state: 'needs_attention', reason: 'nomi_missing' });
    const asked = h.nomi.calls.length;
    page = await b.get('/');
    expect(page.text).toContain('Choose your Nomi again');
    expect(page.text).toContain('Confirm your phone below first');
    expect(page.text).not.toContain('name="nomiId"');
    expect(h.nomi.calls.length).toBe(asked);

    const code = (await b.post('/setup/confirm-code')).json;
    expect(code).toMatchObject({ ok: true, last4: '0100', minutes: 15 });
    page = await b.get('/');
    expect(page.text).toContain('data-poll="3000"');
    expect(page.text).toContain('Get a new code');
    expect(page.text).toContain('id="pair-live" data-step="status"');
    expect(page.text).not.toContain(code.code);

    // Texts wait while the binding needs attention, so the page's own poll reads the confirmation.
    h.chert.messages = [{ id: 'conf-1', line_id: LINE, direction: 'inbound', masked_recipient: OWNER_MASK,
      text: code.code, created_at: h.now().toISOString() }];
    expect(JSON.parse((await b.get('/setup/status.json')).text)).toEqual({ step: 'status', state: 'needs_attention', reason: 'nomi_missing', calls: 'unavailable' });
    page = await b.get('/');
    expect(page.text).not.toContain('data-limited');
    expect(page.text).not.toContain('Confirm it is you');
    expect(page.text).toContain('name="nomiId"');
    expect(page.text).toContain('data-post="/setup/nomi-key"');
    expect((await b.post('/setup/nomi', { nomiId: NOMI_A })).json).toEqual({ ok: true });

    expectNoSecrets(b.seen);
    expectNoSecrets(h.logs, [code.code]);
  });

  it('lets a session that has not confirmed the phone disconnect', async () => {
    const h = harness();
    const session = await ready(h);
    const b = new Browser(h);
    await signInOverHttp(h, b, 'status');
    expect((await b.post('/disconnect')).json).toEqual({ ok: true });
    expect((await h.store.getBinding(session.bindingId))!.state).toBe('disconnected');
    expect((await b.get('/')).text).toContain('data-step="disconnected"');
  });
});

describe('free trial line over HTTP', () => {
  it('offers a trial line to a project without one, links to the verification, and moves on once the phone is verified', async () => {
    const h = harness({ voice: true });
    h.chert.lines = [];
    const b = new Browser(h);
    await signInOverHttp(h, b, 'trial_line');
    let page = await b.get('/');
    expect(page.text).toContain('data-step="trial_line"');
    expect(page.text).toContain('data-poll="0"');
    expect(page.text).toContain('Step 1 of 5');
    expect(page.text).toContain('Get a free trial line');
    expect(page.text).toContain('A free trial line is for trying your Nomi on Chert.');
    expect(page.text).toContain('only within 24 hours of the last text from that phone');
    expect(page.text).toContain('Call minutes on a trial are limited.');
    expect(page.text).toContain('data-post="/setup/trial-line"');
    expect(page.text).toContain('>Get a trial line</button>');
    expect(page.text).not.toMatch(/[\u2013\u2014]/);

    expect((await b.post('/setup/trial-line')).json).toEqual({ ok: true });
    const id = [...h.chert.onboardings.keys()][0]!;
    page = await b.get('/');
    expect(page.text).toContain('data-step="trial_verify"');
    expect(page.text).toContain('data-poll="3000"');
    expect(page.text).toContain('Verify your phone on Chert');
    expect(page.text).toContain(`href="${CHERT_ORIGIN}/cli/onboarding?session=${id}&amp;project=${PROJECT}"`);
    expect(page.text).not.toMatch(/[\u2013\u2014]/);
    expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe('trial_verify');
    // A reload resumes the same request.
    expect((await b.get('/')).text).toContain(`session=${id}`);

    h.chert.setOnboardings('ready');
    h.advance(TRIAL_POLL_MS);
    expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe('chert_key');
    page = await b.get('/');
    expect(page.text).toContain('data-step="chert_key"');
    expect(page.text).toContain('Create API key');
    expect(h.chert.find('POST', '/api/v1/onboarding')).toHaveLength(1);

    expectNoSecrets(b.seen);
    expectNoSecrets(h.logs, [LINE_NUMBER]);
  });

  it('answers a refusal with its sentence, and leaves calls out of the facts without voice', async () => {
    const h = harness();
    h.chert.lines = [];
    const b = new Browser(h);
    await signInOverHttp(h, b, 'trial_line');
    const page = await b.get('/');
    expect(page.text).not.toContain('Call minutes');
    h.chert.onboardingRefusal = { status: 402, code: 'shared_trial_exhausted' };
    const res = await b.post('/setup/trial-line');
    expect(res.res.status).toBe(409);
    expect(res.json).toEqual({ ok: false, error: TRIAL_SAY.exhausted });
    h.chert.onboardingRefusal = { status: 503, code: 'shared_no_capacity' };
    const busy = await b.post('/setup/trial-line');
    expect(busy.res.status).toBe(503);
    expect(busy.json).toEqual({ ok: false, error: TRIAL_SAY.noCapacity });
    expect((await b.get('/')).text).toContain('data-step="trial_line"');
    expectNoSecrets(b.seen);
  });

  it('shows the sentence of an ended request on the trial line offer', async () => {
    const h = harness();
    h.chert.lines = [];
    const b = new Browser(h);
    await signInOverHttp(h, b, 'trial_line');
    await b.post('/setup/trial-line');
    h.chert.setOnboardings('expired');
    expect(JSON.parse((await b.get('/setup/status.json')).text).step).toBe('trial_line');
    const page = await b.get('/');
    expect(page.text).toContain('data-step="trial_line"');
    expect(page.text).toContain(SAY.trialEnded);
  });
});

describe('web security', () => {
  it('sets strict headers with a nonce on every page', async () => {
    const h = harness({ publicOrigin: 'https://nomi.example.test' });
    const res = await h.app.request('/');
    const html = await res.text();
    const csp = res.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
    const json = await h.app.request('/setup/status.json');
    expect(json.headers.get('cache-control')).toBe('no-store');
    expect(json.headers.get('x-frame-options')).toBe('DENY');
    // A fresh nonce for each response.
    const again = (await h.app.request('/')).headers.get('content-security-policy')!;
    expect(again).not.toBe(csp);
    // No em or en dash in any page.
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('issues a signed HttpOnly SameSite=Lax cookie, Secure with a host prefix on https', async () => {
    const secure = harness({ publicOrigin: 'https://nomi.example.test' });
    const res = await new Browser(secure).post('/setup/start');
    const cookie = res.res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^__Host-nomi_setup=[0-9a-f-]{36}\.[A-Za-z0-9_-]{43};/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//i);

    const plain = harness();
    const local = (await new Browser(plain).post('/setup/start')).res.headers.get('set-cookie')!;
    expect(local).toMatch(/^nomi_setup=/);
    expect(local).not.toMatch(/Secure/i);
  });

  it('refuses a POST without this origin', async () => {
    const h = harness();
    const b = new Browser(h);
    for (const origin of [null, 'https://elsewhere.example', 'null', 'http://localhost:8080/']) {
      const res = await b.post('/setup/start', {}, { origin });
      expect(res.res.status).toBe(403);
      expect(res.json.ok).toBe(false);
    }
    expect(h.chert.find('POST', '/api/v1/cli/logins')).toHaveLength(0);
    expect(b.cookie).toBeUndefined();
  });

  it('refuses a POST without the session form token, or with another one', async () => {
    const h = harness();
    const b = new Browser(h);
    await signInOverHttp(h, b);
    expect((await b.post('/setup/chert-key', { key: TOKENS.apiKey }, { csrf: null })).res.status).toBe(403);
    expect((await b.post('/setup/chert-key', { key: TOKENS.apiKey }, { csrf: 'A'.repeat(43) })).res.status).toBe(403);
    expect((await b.post('/disconnect', {}, { csrf: null })).res.status).toBe(403);
    expect(await h.store.getSecret((await h.store.listBindings(['setup']))[0]!.id, 'chert_api_key')).toBeUndefined();
    expect((await b.post('/setup/chert-key', { key: TOKENS.apiKey })).res.status).toBe(200);
  });

  it('refuses a trial line POST without this origin or the session form token', async () => {
    const h = harness();
    h.chert.lines = [];
    const b = new Browser(h);
    await signInOverHttp(h, b, 'trial_line');
    for (const origin of [null, 'https://elsewhere.example', 'null', 'http://localhost:8080/']) {
      const res = await b.post('/setup/trial-line', {}, { origin });
      expect(res.res.status).toBe(403);
      expect(res.json.ok).toBe(false);
    }
    for (const csrf of [null, 'A'.repeat(43)]) expect((await b.post('/setup/trial-line', {}, { csrf })).res.status).toBe(403);
    const anonymous = await h.app.request('/setup/trial-line', { method: 'POST', headers: { origin: h.config.publicOrigin } });
    expect(anonymous.status).toBe(401);
    expect(h.chert.find('POST', '/api/v1/onboarding')).toHaveLength(0);
    expect((await b.post('/setup/trial-line')).res.status).toBe(200);
    expect(h.chert.find('POST', '/api/v1/onboarding')).toHaveLength(1);
  });

  it('refuses a tampered or forged cookie', async () => {
    const h = harness();
    const b = new Browser(h);
    await signInOverHttp(h, b);
    const [name, value] = b.cookie!.split('=') as [string, string];
    const [id, sig] = value.split('.') as [string, string];
    const flipped = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    const forgedId = '00000000-0000-4000-8000-000000000000';
    for (const cookie of [`${name}=${id}.${flipped}`, `${name}=${forgedId}.${sig}`, `${name}=${id}`, `${name}=${id}.`]) {
      const page = await h.app.request('/', { headers: { cookie } });
      const html = await page.text();
      expect(html).toContain('data-step="start"');
      expect(page.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
      const post = await h.app.request('/setup/chert-key', {
        method: 'POST', body: `key=${TOKENS.apiKey}`,
        headers: { cookie, origin: h.config.publicOrigin, 'x-csrf-token': b.csrf, 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(post.status).toBe(401);
      const avatar = await h.app.request(`/avatar/${NOMI_A}`, { headers: { cookie } });
      expect(avatar.status).toBe(404);
    }
  });

  it('ends an idle setup session after an hour', async () => {
    const h = harness();
    const b = new Browser(h);
    await signInOverHttp(h, b);
    h.advance(61 * 60_000);
    expect((await b.get('/')).text).toContain('data-step="start"');
    expect((await b.post('/setup/chert-key', { key: TOKENS.apiKey })).res.status).toBe(401);
  });

  it('limits the size of a POST body', async () => {
    const h = harness();
    const b = new Browser(h);
    await signInOverHttp(h, b);
    const res = await b.post('/setup/chert-key', {}, { body: `key=${'a'.repeat(20_000)}` });
    expect(res.res.status).toBe(413);
  });

  it('answers 404 on the operator route without the right bearer token, and counts with it', async () => {
    const off = harness();
    expect((await off.app.request('/operator/bindings', { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })).status).toBe(404);

    const h = harness({ operatorToken: OPERATOR_TOKEN });
    await ready(h);
    expect((await h.app.request('/operator/bindings')).status).toBe(404);
    expect((await h.app.request('/operator/bindings', { headers: { authorization: `Bearer ${OPERATOR_TOKEN}x` } })).status).toBe(404);
    expect((await h.app.request('/operator/bindings', { headers: { authorization: OPERATOR_TOKEN } })).status).toBe(404);
    const res = await h.app.request('/operator/bindings', { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json() as any;
    expect(body.states).toEqual({ setup: 0, ready: 1, needs_attention: 0, disconnected: 0 });
    expect(body.bindings).toHaveLength(1);
    expectNoSecrets([JSON.stringify(body)], ['0100', 'Ava']);
  });

  it('answers the health check without state or secrets', async () => {
    const h = harness();
    const res = await h.app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('answers 404 for an unknown path and for an avatar without a session', async () => {
    const h = harness();
    expect((await h.app.request('/nope')).status).toBe(404);
    expect((await h.app.request(`/avatar/${NOMI_A}`)).status).toBe(404);
  });

  it('serves the Chert logo from this origin, cached for a year under a URL with its digest', async () => {
    const h = harness();
    expect(LOGO.src).toMatch(/^\/assets\/chert-logo\.png\?v=[0-9a-f]{12}$/);
    const res = await h.app.request(LOGO.src);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe(ASSET_CACHE);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(bytes.byteLength).toBe(10_896);
    const unknown = await h.app.request('/assets/other.png');
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
  });
});

describe('sign-in start limits', () => {
  const start = (h: Harness, forwarded?: string, socket = '192.0.2.10') => h.app.request('/setup/start', {
    method: 'POST', headers: { origin: h.config.publicOrigin, ...(forwarded ? { 'x-forwarded-for': forwarded } : {}) },
  }, { incoming: { socket: { remoteAddress: socket } } });

  it('allows a small burst of starts from one address, then one every twelve seconds, with a calm refusal', async () => {
    const h = harness();
    for (let i = 0; i < 5; i += 1) expect((await start(h, '203.0.113.7')).status).toBe(200);
    // The first forwarded address is the client; the proxies after it are not.
    const refused = await start(h, '203.0.113.7, 10.0.0.1');
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ ok: false, error: START_LIMITED });
    expect(refused.headers.get('retry-after')).toBe('12');
    expect(h.chert.find('POST', '/api/v1/cli/logins')).toHaveLength(5);
    expect(await h.store.listBindings(['setup'])).toHaveLength(5);
    // Another client still starts.
    expect((await start(h, '198.51.100.9')).status).toBe(200);
    h.advance(12_000);
    expect((await start(h, '203.0.113.7')).status).toBe(200);
    expect((await start(h, '203.0.113.7')).status).toBe(429);
    expect(h.logs.join('\n')).not.toMatch(/203\.0\.113|198\.51\.100/);
  });

  it('keys on the socket address without a forwarded header, and caps all clients together', async () => {
    const h = harness();
    for (let i = 0; i < 5; i += 1) expect((await start(h, undefined, '192.0.2.10')).status).toBe(200);
    expect((await start(h, undefined, '192.0.2.10')).status).toBe(429);
    for (let i = 0; i < 55; i += 1) expect((await start(h, `198.51.100.${i}`)).status).toBe(200);
    expect((await start(h, '198.51.100.200')).status).toBe(429);
    expect(h.chert.find('POST', '/api/v1/cli/logins')).toHaveLength(60);
  });

  it('refuses a foreign origin before it counts', async () => {
    const h = harness();
    for (let i = 0; i < 10; i += 1) {
      const res = await h.app.request('/setup/start', { method: 'POST', headers: { origin: 'https://evil.example.test', 'x-forwarded-for': '203.0.113.7' } });
      expect(res.status).toBe(403);
    }
    expect((await start(h, '203.0.113.7')).status).toBe(200);
  });

  it('keeps a bounded number of client buckets', () => {
    let t = 0;
    const limiter = new StartLimiter({ maxClients: 3 }, () => t);
    for (const client of ['a', 'b', 'c', 'd', 'e']) expect(limiter.take(client)).toBe(true);
    expect(limiter.size).toBe(3);
    t += 60_000;
    expect(limiter.take('a')).toBe(true);
  });
});

describe('page markup', () => {
  const NONCE = 'bm9uY2UtZm9yLXRlc3Rz';
  const NOW = new Date('2026-11-30T12:00:00Z');
  const NOMIS = [{ id: NOMI_A, name: 'Ava' }, { id: 'nomi-b', name: 'Juniper' }];
  const view = (patch: Partial<SetupView>): SetupView => ({
    step: 'start', notice: null, voice: true, voiceChoice: null, signIn: null, trial: null, lineNumber: LINE_NUMBER, ownerLast4: '0100', nomi: null,
    pairing: { active: false, expiresAt: null }, state: 'setup', reason: null, calls: 'unavailable', loginExpiresAt: null, limits: null, limited: false,
    ...patch,
  });
  const REASONS: AttentionReason[] = ['nomi_key_invalid', 'nomi_missing', 'chert_login_expired', 'chert_key_invalid', 'line_unavailable', 'line_taken'];

  /** Every step and status state, with or without calls, and the not found page. */
  function pages(voice: boolean): Array<[string, string]> {
    const status = (patch: Partial<SetupView>) => view({
      voice, step: 'status', state: 'ready', calls: voice ? 'on' : 'off', nomi: { id: NOMI_A, name: 'Ava' }, loginExpiresAt: new Date('2026-12-03T00:00:00Z'), ...patch,
    });
    const views: Array<[string, SetupView]> = [
      ['start', view({ voice, state: null, notice: 'The sign-in code ran out.' })],
      ['signin', view({ voice, step: 'signin', signIn: { userCode: 'ABCD-EFGH', url: `${CHERT_ORIGIN}/cli/login?code=ABCD-EFGH`, expiresAt: new Date(NOW.getTime() + 600_000), intervalMs: 5000 } })],
      ['trial_line', view({ voice, step: 'trial_line' })],
      ['trial_verify', view({ voice, step: 'trial_verify', trial: { verificationUrl: `${CHERT_ORIGIN}/cli/onboarding?session=s&project=p`, expiresAt: null } })],
      ['chert_key', view({ voice, step: 'chert_key' })],
      ['nomi_key', view({ voice, step: 'nomi_key' })],
      ['choose', view({ voice, step: 'choose' })],
      ['phone', view({ voice, step: 'phone' })],
      ['pair', view({ voice, step: 'pair', pairing: { active: true, expiresAt: new Date(NOW.getTime() + 600_000) } })],
      ['status', status({})],
      ...REASONS.map((reason): [string, SetupView] => [`status ${reason}`, status({ reason, state: reason.startsWith('line_') ? 'ready' : 'needs_attention', calls: 'unavailable' })]),
      ['status limited', status({ limited: true })],
      ['status limited with a code', status({ limited: true, pairing: { active: true, expiresAt: new Date(NOW.getTime() + 600_000) } })],
      ...REASONS.map((reason): [string, SetupView] => [`status limited ${reason}`, status({ limited: true, reason, state: reason.startsWith('line_') ? 'ready' : 'needs_attention', calls: 'unavailable' })]),
      ['disconnected', view({ voice, step: 'disconnected', state: 'disconnected' })],
    ];
    return [
      ...views.map(([name, v]): [string, string] => [name, renderPage({ view: v, nonce: NONCE, csrf: 'token', chertOrigin: CHERT_ORIGIN, publicOrigin: 'https://connector.example.com', now: NOW, nomis: NOMIS })]),
      ['not found', renderNotFound(NONCE)],
    ];
  }

  it('keeps every page inside the strict policy: a nonce on each script and style, no style attributes, handlers or outside loads', () => {
    for (const [name, html] of [...pages(true), ...pages(false)]) {
      expect((html.match(/<script\b/g) ?? []).length, name).toBe((html.match(new RegExp(`<script nonce="${NONCE}">`, 'g')) ?? []).length);
      expect((html.match(/<style\b/g) ?? []).length, name).toBe(1);
      expect(html, name).toContain(`<style nonce="${NONCE}">`);
      expect(html, name).not.toMatch(/\sstyle=/);
      expect(html, name).not.toMatch(/\son[a-z]+=/i);
      expect(html.match(/<link\b[^>]*>/g), name).toEqual([`<link rel="icon" type="image/png" href="${PREVIEW_IMAGE.src}">`]);
      expect(html, name).not.toMatch(/@import|\ssrc="(https?:)?\/\//);
      expect(html.match(/url\((?!#)/g), name).toBeNull();
      expect(html, name).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('shows the Chert logo, the theme switch and the art on every page', () => {
    for (const [name, html] of pages(true)) {
      expect(html, name).toContain(`<img src="${LOGO.src}" alt="Chert"`);
      expect(html, name).toContain('<span class="brand-name">Nomi</span>');
      expect(html, name).toContain('id="theme-toggle"');
      expect(html, name).toContain('Your Nomi, on your phone.');
      expect(html, name).toContain('<feTurbulence');
    }
  });

  it('follows the system theme, lets the person switch it, and remembers the choice where storage works', () => {
    const [, html] = pages(true)[0]!;
    expect(html).toContain('@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;');
    expect(html).toContain(':root[data-theme="dark"]{color-scheme:dark;');
    expect(html).toMatch(/<head>[\s\S]*try\{var t=localStorage\.getItem\('nomi-theme'\)[\s\S]*\}catch\(e\)\{\}[\s\S]*<\/head>/);
    expect(html).toContain("try { localStorage.setItem('nomi-theme', next); } catch (error)");
    expect(html).toContain('@media (prefers-reduced-motion:reduce)');
  });

  it('gives every id once per page, so each label finds its own field', () => {
    for (const [name, html] of [...pages(true), ...pages(false)]) {
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      expect(ids.filter((id, i) => ids.indexOf(id) !== i), name).toEqual([]);
      for (const [, target] of html.matchAll(/<label for="([^"]+)">/g)) expect(ids, `${name}: label for ${target}`).toContain(target);
    }
  });

  it('numbers the setup steps, and says nothing about calls without voice', () => {
    const expected: Record<string, number> = { signin: 1, trial_line: 1, trial_verify: 1, chert_key: 2, nomi_key: 3, choose: 4, phone: 5, pair: 5 };
    for (const [name, html] of pages(true)) {
      if (expected[name]) expect(html, name).toContain(`<p class="step">Step ${expected[name]} of 5</p>`);
      else expect(html, name).not.toMatch(/Step \d of 5/);
    }
    for (const [name, html] of pages(false)) {
      expect(html, name).not.toContain('FaceTime');
      expect(html, name).not.toContain('facetime-audio:');
      if (name !== 'not found') expect(html, name).toContain('Over iMessage, through a Chert line.');
    }
    expect(pages(true).find(([name]) => name === 'status')![1]).toContain('iMessage and FaceTime Audio, through a Chert line.');
  });

  it('offers a copy button for the pairing code, shown by the script only where the clipboard works', () => {
    const pair = pages(true).find(([name]) => name === 'pair')![1];
    expect(pair).toContain('<button type="button" class="btn secondary copy" id="pair-copy" hidden>');
    expect(pair).toContain('<p class="code" id="pair-code" aria-live="polite"></p>');
    expect(pair).toContain('if (copy && navigator.clipboard && window.isSecureContext)');
  });

  it('shows a refused key under its field and marks the field', () => {
    const key = pages(true).find(([name]) => name === 'chert_key')![1];
    expect(key).toMatch(/<input id="chert-key"[^>]*>\s*<p class="hint" id="chert-key-hint">[^<]*<\/p><\/div><p class="error" role="alert"><\/p><div class="actions">/);
    expect(key).toContain("field.setAttribute('aria-invalid', 'true')");
  });
});

it('serves only fixed voice previews with same-origin media policy and no synthesis endpoint', async () => {
  const h = harness();
  for (const voice of ['coral', 'ash', 'alloy']) {
    const response = await h.app.request(`/assets/voices/${voice}.mp3`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(response.headers.get('content-security-policy')).toContain("media-src 'self'");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  }
  expect((await h.app.request('/assets/voices/unknown.mp3')).status).toBe(404);
});
