import { describe, expect, it, vi } from 'vitest';
import {
  PAIRING_ALPHABET, PAIRING_TTL_MS, SAY, SetupError, SetupService, STATUS_SESSION_MS, TRIAL_POLL_MS, TRIAL_SAY, pairingCandidates,
} from '../src/core/setup.js';
import { NomiClient } from '../src/nomi/client.js';
import { fieldAad } from '../src/seal.js';
import type { SetupSession } from '../src/store/types.js';
import {
  atPair, atPhone, atTrial, CHERT_ORIGIN, CREDENTIAL_PATTERN, harness, type Harness, LINE, LINE_NUMBER, NOMI_A, NOMI_B, NOMI_KEY,
  NOMI_ORIGIN, ONBOARDING_EXPIRES, OWNER_PHONE, PROJECT, ready, signedIn, signedInAgain, TOKENS,
} from './helpers/setup-fakes.js';

const OWNER_MASK = '•••0100';

async function refusal(promise: Promise<unknown>): Promise<SetupError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SetupError) return error;
    throw error;
  }
  throw new Error('expected a SetupError');
}

describe('sign in with Chert', () => {
  it('waits while pending, keeps to the interval, then stores the credential sealed', async () => {
    const h = harness();
    const session = await h.setup.startSignIn(undefined);
    const view = await h.setup.view(session);
    expect(view.step).toBe('signin');
    expect(view.signIn).toMatchObject({ userCode: 'ABCD-EFGH', url: 'https://app.trychert.com/cli/login?code=ABCD-EFGH', intervalMs: 5000 });

    expect(await h.setup.pollSignIn(session)).toEqual({ status: 'pending' });
    // Within Chert's interval nothing is asked.
    h.chert.login = 'approved';
    expect(await h.setup.pollSignIn(session)).toEqual({ status: 'pending' });
    expect(h.chert.find('POST', '/api/v1/cli/logins/token')).toHaveLength(1);

    h.advance(5000);
    const result = await h.setup.pollSignIn(session);
    expect(result.status).toBe('approved');
    const binding = (await h.store.getBinding(session.bindingId))!;
    expect(binding).toMatchObject({ state: 'setup', chertProjectId: PROJECT, chertLineId: LINE, lineNumber: '+16505550123' });
    expect(binding.chertLoginExpiresAt?.getTime()).toBe(h.now().getTime() + 30 * 24 * 3600 * 1000);
    const sealed = await h.store.getSecret(session.bindingId, 'chert_login');
    expect(sealed).toBeDefined();
    expect(sealed).not.toContain(TOKENS.login);
    expect(h.sealer.open(sealed!, fieldAad(session.bindingId, 'chert_login'))).toBe(TOKENS.login);
    expect((await h.setup.view((await h.store.getSetupSession(session.id))!)).step).toBe('chert_key');
    // The session handed back is current: no spent device code on it.
    if (result.status !== 'approved') return;
    expect(result.session.deviceCodeSealed).toBeNull();
    expect((await h.setup.view(result.session)).step).toBe('chert_key');
  });

  it('reports a code that Chert says expired, and goes back to the start with a sentence', async () => {
    const h = harness();
    const session = await h.setup.startSignIn(undefined);
    h.chert.login = 'expired';
    expect(await h.setup.pollSignIn(session)).toEqual({ status: 'expired' });
    const view = await h.setup.view((await h.store.getSetupSession(session.id))!);
    expect(view.step).toBe('start');
    expect(view.notice).toBe(SAY.signInExpired);
    expect(await h.store.getSecret(session.bindingId, 'chert_login')).toBeUndefined();
  });

  it('stops asking once the code runs out locally', async () => {
    const h = harness();
    const session = await h.setup.startSignIn(undefined);
    h.advance(601_000);
    expect(await h.setup.pollSignIn(session)).toEqual({ status: 'expired' });
    expect(h.chert.find('POST', '/api/v1/cli/logins/token')).toHaveLength(0);
  });

  it('refuses a viewer and keeps no credential', async () => {
    const h = harness();
    h.chert.role = 'viewer';
    const session = await h.setup.startSignIn(undefined);
    h.chert.login = 'approved';
    expect(await h.setup.pollSignIn(session)).toEqual({ status: 'refused', message: SAY.role });
    expect(await h.store.getSecret(session.bindingId, 'chert_login')).toBeUndefined();
    const view = await h.setup.view((await h.store.getSetupSession(session.id))!);
    expect(view).toMatchObject({ step: 'start', notice: SAY.role });
  });

  it('sends a project without a line, with only an offline line, or without a Shared allocation to the trial line step', async () => {
    for (const arrange of [
      (h: Harness) => { h.chert.lines = []; },
      (h: Harness) => { h.chert.lines[0].status = 'offline'; },
      (h: Harness) => { h.chert.allowance = { shared: false, plan: null }; },
    ]) {
      const h = harness();
      arrange(h);
      const session = await h.setup.startSignIn(undefined);
      h.chert.login = 'approved';
      const result = await h.setup.pollSignIn(session);
      expect(result.status).toBe('approved');
      if (result.status !== 'approved') return;
      expect(await h.store.getBinding(result.session.bindingId)).toMatchObject({ state: 'setup', chertProjectId: PROJECT, chertLineId: null, lineNumber: null });
      expect(await h.secrets.get(result.session.bindingId, 'chert_login')).toBe(TOKENS.login);
      expect(await h.setup.view(result.session)).toMatchObject({ step: 'trial_line', notice: null, trial: null });
      // The API key step stays closed until the project has a line, and nothing is asked of Chert before the person does.
      expect((await refusal(h.setup.setChertApiKey(result.session, TOKENS.apiKey))).code).toBe('wrong_step');
      expect(h.chert.find('POST', '/api/v1/onboarding')).toHaveLength(0);
    }
  });

  it('signing in again reaches the ready binding of the project and renews an expired sign-in', async () => {
    const h = harness();
    const first = await ready(h);
    await h.store.updateBinding(first.bindingId, { state: 'needs_attention', reason: 'chert_login_expired' });
    const again = await h.setup.startSignIn(undefined);
    h.chert.login = 'approved';
    const result = await h.setup.pollSignIn(again);
    expect(result.status).toBe('approved');
    if (result.status !== 'approved') return;
    expect(result.session.bindingId).toBe(first.bindingId);
    expect(result.session.expiresAt.getTime()).toBe(h.now().getTime() + STATUS_SESSION_MS);
    expect(await h.store.getBinding(first.bindingId)).toMatchObject({ state: 'ready', reason: null });
    // The empty binding made for the sign-in is closed, and its session is gone.
    expect((await h.store.getBinding(again.bindingId))!.state).toBe('disconnected');
    expect(await h.store.getSetupSession(again.id)).toBeUndefined();
  });
});

describe('abandoned setups', () => {
  it('closes a setup Chert never approved after an hour, and an approved one after a day', async () => {
    const h = harness();
    const unapproved = await h.setup.startSignIn(undefined);
    const approved = await signedIn(h);
    const touched = Math.max(...await Promise.all([unapproved, approved].map(async s => (await h.store.getBinding(s.bindingId))!.updatedAt.getTime())));
    h.clock.t = touched + 59 * 60_000;
    expect(await h.setup.sweepAbandoned()).toBe(0);
    h.clock.t = touched + 60 * 60_000;
    expect(await h.setup.sweepAbandoned()).toBe(1);
    expect((await h.store.getBinding(unapproved.bindingId))!.state).toBe('disconnected');
    expect(await h.store.getBinding(approved.bindingId)).toMatchObject({ state: 'setup', chertProjectId: PROJECT });
    h.clock.t = touched + 24 * 60 * 60_000 - 1;
    expect(await h.setup.sweepAbandoned()).toBe(0);
    h.clock.t = touched + 24 * 60 * 60_000;
    expect(await h.setup.sweepAbandoned()).toBe(1);
    expect((await h.store.getBinding(approved.bindingId))!.state).toBe('disconnected');
    expect(await h.store.getSecret(approved.bindingId, 'chert_login')).toBeUndefined();
  });
});

describe('keys and the Nomi choice', () => {
  it('refuses a malformed, a wrong and a read-only Chert API key, and keeps none of them', async () => {
    const h = harness();
    const session = await signedIn(h);
    expect((await refusal(h.setup.setChertApiKey(session, 'hello'))).message).toBe(SAY.chertKeyFormat);
    const wrong = await refusal(h.setup.setChertApiKey(session, `ftk_${'X'.repeat(64)}`));
    expect(wrong.message).toMatch(/Chert did not accept this key/);
    const readOnly = await refusal(h.setup.setChertApiKey(session, TOKENS.readOnlyKey));
    expect(readOnly.message).toMatch(/read and write/);
    expect(await h.store.getSecret(session.bindingId, 'chert_api_key')).toBeUndefined();
    await h.setup.setChertApiKey(session, `  ${TOKENS.apiKey}\n`);
    expect(await h.secrets.get(session.bindingId, 'chert_api_key')).toBe(TOKENS.apiKey);
    const check = h.chert.find('GET', '/api/v1/shared-messages').at(-1)!;
    expect(check).toMatchObject({ auth: `Bearer ${TOKENS.apiKey}`, project: PROJECT });
  });

  it('refuses a malformed and an unknown Nomi key with plain sentences', async () => {
    const h = harness();
    const session = await signedIn(h);
    await h.setup.setChertApiKey(session, TOKENS.apiKey);
    expect((await refusal(h.setup.setNomiKey(session, 'not a key'))).message).toBe(SAY.nomiKeyFormat);
    const unknown = await refusal(h.setup.setNomiKey(session, '99999999-9999-4999-8999-999999999999'));
    expect(unknown.message).toMatch(/Nomi did not accept this key/);
    expect(await h.store.getSecret(session.bindingId, 'nomi_api_key')).toBeUndefined();
    await h.setup.setNomiKey(session, NOMI_KEY);
    expect(await h.secrets.get(session.bindingId, 'nomi_api_key')).toBe(NOMI_KEY);
    expect(await h.setup.nomis(session)).toEqual([{ id: NOMI_A, name: 'Ava' }, { id: NOMI_B, name: 'Bo' }]);
  });

  it('refuses a Nomi that is not in the account', async () => {
    const h = harness();
    const session = await signedIn(h);
    await h.setup.setChertApiKey(session, TOKENS.apiKey);
    await h.setup.setNomiKey(session, NOMI_KEY);
    const error = await refusal(h.setup.chooseNomi(session, '66666666-6666-4666-8666-666666666666'));
    expect(error.message).toBe(SAY.nomiNotInAccount);
    expect((await h.store.getBinding(session.bindingId))!.nomiId).toBeNull();
    await h.setup.chooseNomi(session, NOMI_B);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ nomiId: NOMI_B, nomiName: 'Bo' });
  });

  it('does not open a step before the one it depends on', async () => {
    const h = harness();
    const session = await signedIn(h);
    expect((await refusal(h.setup.setNomiKey(session, NOMI_KEY))).code).toBe('wrong_step');
    expect((await refusal(h.setup.setPhone(session, OWNER_PHONE))).code).toBe('wrong_step');
  });

  it('serves an avatar only for a Nomi of the account, and caches it', async () => {
    const h = harness();
    const session = await atPhone(h);
    expect(await h.setup.avatar(session, '66666666-6666-4666-8666-666666666666')).toBeUndefined();
    const avatar = await h.setup.avatar(session, NOMI_A);
    expect(avatar?.contentType).toBe('image/webp');
    const fetched = h.nomi.calls.filter(c => c.path.endsWith('/avatar')).length;
    await h.setup.avatar(session, NOMI_A);
    expect(h.nomi.calls.filter(c => c.path.endsWith('/avatar')).length).toBe(fetched);
  });
});

describe('pairing', () => {
  it('stores the phone sealed and issues a 6-character code from the unambiguous alphabet, stored only as a digest', async () => {
    const h = harness();
    const session = await atPhone(h);
    expect((await refusal(h.setup.setPhone(session, '415 555 0100'))).message).toBe(SAY.phoneInvalid);
    const code = await h.setup.setPhone(session, '+1 (415) 555-0100');
    expect(code.code).toMatch(new RegExp(`^[${PAIRING_ALPHABET}]{6}$`));
    expect(code.expiresAt.getTime()).toBe(h.now().getTime() + PAIRING_TTL_MS);
    const stored = (await h.store.getSetupSession(session.id))!;
    expect(stored.pairingDigest).toBe(h.sealer.digest(code.code, 'pairing'));
    expect(JSON.stringify(stored)).not.toContain(code.code);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ ownerLast4: '0100' });
    expect(await h.store.getSecret(session.bindingId, 'owner_phone')).not.toContain('4155550100');
    expect(await h.secrets.get(session.bindingId, 'owner_phone')).toBe(OWNER_PHONE);
  });

  it('tells the supervisor once a setup can pair, so its message loop starts at once', async () => {
    const h = harness();
    const session = await atPhone(h);
    expect(h.changed).not.toContain(session.bindingId);
    await h.setup.setPhone(session, '+1 (415) 555-0100');
    expect(h.changed).toContain(session.bindingId);
  });

  it('pairs on the code, any case, inside other words, from the owner phone; then the binding is ready and a confirmation is sent', async () => {
    const h = harness();
    const { session, code } = await atPair(h);
    const at = new Date(h.now().getTime() + 1000);
    expect(await h.setup.tryPair(session.bindingId, { id: 'in-1', text: `  my code is ${code.code.toLowerCase()} thanks `, maskedRecipient: OWNER_MASK, createdAt: at })).toBe(true);
    const binding = (await h.store.getBinding(session.bindingId))!;
    expect(binding).toMatchObject({ state: 'ready', reason: null, messagesSince: at, connectorBindingId: null });
    expect(h.changed).toContain(session.bindingId);
    const send = h.chert.find('POST', '/api/v1/shared-messages');
    expect(send).toHaveLength(1);
    expect(send[0]).toMatchObject({ auth: `Bearer ${TOKENS.apiKey}`, project: PROJECT,
      body: { line_id: LINE, recipient: OWNER_PHONE, text: 'Paired with Ava. Text here anytime.' } });
    expect(send[0]!.idempotency).toMatch(/^nomi-pair-[A-Za-z0-9_-]{20,}$/);
    // The code is spent and the session now lasts for the status page.
    const stored = (await h.store.getSetupSession(session.id))!;
    expect(stored.pairingDigest).toBeNull();
    expect(stored.expiresAt.getTime()).toBe(h.now().getTime() + STATUS_SESSION_MS);
    expect(await h.setup.tryPair(session.bindingId, { id: 'in-2', text: code.code, maskedRecipient: OWNER_MASK, createdAt: at })).toBe(false);
  });

  it('refuses a wrong code, a wrong sender and an expired code', async () => {
    const h = harness();
    const { session, code } = await atPair(h);
    const wrong = [...code.code].map(ch => (ch === 'A' ? 'B' : 'A')).join('');
    expect(await h.setup.tryPair(session.bindingId, { id: 'm1', text: wrong, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(false);
    expect(await h.setup.tryPair(session.bindingId, { id: 'm2', text: code.code, maskedRecipient: '•••9999', createdAt: h.now() })).toBe(false);
    expect(await h.setup.tryPair(session.bindingId, { id: 'm3', text: code.code, maskedRecipient: null, createdAt: h.now() })).toBe(false);
    expect(await h.setup.tryPair(session.bindingId, { id: 'm4', text: null, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(false);
    h.advance(PAIRING_TTL_MS + 1);
    expect(await h.setup.tryPair(session.bindingId, { id: 'm5', text: code.code, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(false);
    expect((await h.store.getBinding(session.bindingId))!.state).toBe('setup');
    expect(h.chert.find('POST', '/api/v1/shared-messages')).toHaveLength(0);
    // A new code works.
    const fresh = await h.setup.newPairingCode(session);
    expect(await h.setup.tryPair(session.bindingId, { id: 'm6', text: fresh.code, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(true);
  });

  it('finds candidate codes in words and in a compact text', () => {
    expect(pairingCandidates('code: abc234!')).toEqual(['ABC234']);
    expect(pairingCandidates('ab c2 34')).toEqual(['ABC234']);
    expect(pairingCandidates('hello')).toEqual([]);
  });

  it('marks the Chert API key invalid when the confirmation is refused', async () => {
    const h = harness();
    const { session, code } = await atPair(h);
    h.chert.apiKeys.set(TOKENS.apiKey, 401);
    expect(await h.setup.tryPair(session.bindingId, { id: 'in-1', text: code.code, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(true);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'needs_attention', reason: 'chert_key_invalid' });
  });
});

describe('finalize with calls', () => {
  it('enrolls and activates a connector binding with the expected binding and the line generation', async () => {
    const h = harness({ voice: true });
    const stale = '77777777-7777-4777-8777-777777777777';
    h.chert.connectors = [{ name: 'old', scope: h.chert.scope(stale), state: 'active', connected: false }];
    const session = await ready(h);
    const enroll = h.chert.find('POST', '/api/v1/connectors', 'enroll');
    expect(enroll).toHaveLength(1);
    expect(enroll[0]!.body).toEqual({ action: 'enroll', line_id: LINE, name: 'nomi-connector', environment: 'production', session_mode: 'byor' });
    expect(enroll[0]!.auth).toBe(`Bearer ${TOKENS.login}`);
    const enrolled = h.chert.enrolled[0]!;
    const activate = h.chert.find('POST', '/api/v1/connectors', 'activate');
    expect(activate.map(c => c.body)).toEqual([{ action: 'activate', binding_id: enrolled, expected_binding_id: stale, assignment_generation: 7 }]);
    const binding = (await h.store.getBinding(session.bindingId))!;
    expect(binding).toMatchObject({ state: 'ready', reason: null, connectorBindingId: enrolled });
    expect(binding.connectorScope).toMatchObject({ binding_id: enrolled, line_id: LINE });
    expect(await h.secrets.get(session.bindingId, 'connector_connection')).toBe(TOKENS.connection);
    expect(await h.secrets.get(session.bindingId, 'connector_recovery')).toBe(TOKENS.recovery);
    expect(h.chert.find('POST', '/api/v1/shared-messages')[0]!.body.text)
      .toBe('Paired with Ava. Text here anytime, or call this number on FaceTime Audio.');
    expect((await h.setup.view((await h.store.getSetupSession(session.id))!)).calls).toBe('on');
  });

  it('activates with no expected binding when the line has none', async () => {
    const h = harness({ voice: true });
    await ready(h);
    expect(h.chert.find('POST', '/api/v1/connectors', 'activate')[0]!.body.expected_binding_id).toBeNull();
  });

  it('leaves a connected session in charge of calls (line_taken) and still goes ready for texts', async () => {
    const h = harness({ voice: true });
    h.chert.connectors = [{ name: 'someone', scope: h.chert.scope('88888888-8888-4888-8888-888888888888'), state: 'active', connected: true }];
    const session = await ready(h);
    expect(h.chert.find('POST', '/api/v1/connectors', 'enroll')).toHaveLength(0);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'ready', reason: 'line_taken', connectorBindingId: null });
    expect(h.chert.find('POST', '/api/v1/shared-messages')[0]!.body.text).toBe('Paired with Ava. Text here anytime.');
    const view = await h.setup.view((await h.store.getSetupSession(session.id))!);
    expect(view.calls).toBe('held_elsewhere');

    // Once that session ends, checking again takes the line.
    h.chert.connectors[0].connected = false;
    await h.setup.recheckCalls((await h.store.getSetupSession(session.id))!);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'ready', reason: null, connectorBindingId: h.chert.enrolled[0] });
  });

  it('reports line_taken when activation loses a race, and revokes its own standby binding', async () => {
    const h = harness({ voice: true });
    h.chert.activateStatus = 409;
    const session = await ready(h);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'ready', reason: 'line_taken', connectorBindingId: null });
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke').map(c => c.body.binding_id)).toEqual([h.chert.enrolled[0]]);
    expect(await h.store.getSecret(session.bindingId, 'connector_connection')).toBeUndefined();
  });

  it('keeps one Nomi per Chert project: an older ready binding is disconnected and its connector may be replaced', async () => {
    const h = harness({ voice: true });
    const { session, code } = await atPair(h);
    // Another browser finished first for the same project.
    const older = await h.store.createBinding();
    const olderConnector = '99999999-9999-4999-8999-999999999999';
    await h.store.updateBinding(older.id, { state: 'ready', chertProjectId: PROJECT, chertLineId: LINE, connectorBindingId: olderConnector });
    await h.secrets.set(older.id, 'nomi_api_key', NOMI_KEY);
    await h.secrets.set(older.id, 'chert_login', TOKENS.login);
    h.chert.connectors = [{ name: 'nomi-connector', scope: h.chert.scope(olderConnector), state: 'active', connected: true }];
    expect(await h.setup.tryPair(session.bindingId, { id: 'in-1', text: code.code, maskedRecipient: OWNER_MASK, createdAt: h.now() })).toBe(true);
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke').map(c => c.body.binding_id)).toEqual([olderConnector]);
    expect((await h.store.getBinding(older.id))!.state).toBe('disconnected');
    expect(await h.store.getSecret(older.id, 'nomi_api_key')).toBeUndefined();
    const activate = h.chert.find('POST', '/api/v1/connectors', 'activate')[0]!;
    expect(activate.body.expected_binding_id).toBe(olderConnector);
    expect((await h.store.getBinding(session.bindingId))!.reason).toBeNull();
  });
});

describe('fixes and disconnect', () => {
  it('a new Nomi key brings back a binding whose key stopped working', async () => {
    const h = harness();
    const session = await ready(h);
    await h.store.updateBinding(session.bindingId, { state: 'needs_attention', reason: 'nomi_key_invalid' });
    await h.setup.setNomiKey(session, NOMI_KEY);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'ready', reason: null });
  });

  it('a key for an account without the chosen Nomi asks to choose again', async () => {
    const h = harness();
    const session = await ready(h);
    h.nomi.nomis = h.nomi.nomis.filter(n => n.uuid !== NOMI_A);
    await h.setup.setNomiKey(session, NOMI_KEY);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'needs_attention', reason: 'nomi_missing' });
    await h.setup.chooseNomi(session, NOMI_B);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'ready', reason: null, nomiId: NOMI_B });
  });

  it('disconnects in order: state, hook, revoke, queued texts skipped, secrets cleared', async () => {
    const events: string[] = [];
    const h = harness({ voice: true, hooks: { bindingChanged: () => { events.push('hook'); } } });
    const session = await ready(h);
    const connector = (await h.store.getBinding(session.bindingId))!.connectorBindingId;
    expect(connector).toBeTruthy();
    for (const id of ['q1', 'q2']) {
      await h.store.insertInbound({ bindingId: session.bindingId, chertMessageId: id, chertCreatedAt: h.now(), state: 'queued',
        textSealed: h.secrets.sealBody(session.bindingId, id, 'text', 'hello'), replySealed: null, replyChertId: null, replyChertState: null,
        outcome: null, attempts: 0, notBefore: null });
    }
    await h.store.insertInbound({ bindingId: session.bindingId, chertMessageId: 'done', chertCreatedAt: h.now(), state: 'replied',
      textSealed: null, replySealed: null, replyChertId: 'x', replyChertState: 'sent', outcome: null, attempts: 1, notBefore: null });
    events.length = 0;
    const store = h.store;
    const update = store.updateBinding.bind(store);
    store.updateBinding = async (id, patch) => { if (patch.state) events.push(`state:${patch.state}`); return update(id, patch); };
    const transition = store.transitionInbound.bind(store);
    store.transitionInbound = async (...args) => { events.push('skip'); return transition(...args); };
    const clear = store.clearSecrets.bind(store);
    store.clearSecrets = async id => { events.push('clear'); return clear(id); };
    h.chert.onCall = call => { if (call.body?.action === 'revoke') events.push('revoke'); };

    await h.setup.disconnect(session.bindingId);
    expect(events).toEqual(['state:disconnected', 'hook', 'revoke', 'skip', 'skip', 'clear']);
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke')[0]!.body.binding_id).toBe(connector);
    expect(await store.getInbound(session.bindingId, 'q1')).toMatchObject({ state: 'skipped', outcome: 'disconnected', textSealed: null });
    expect((await store.getInbound(session.bindingId, 'done'))!.state).toBe('replied');
    for (const name of ['nomi_api_key', 'chert_login', 'chert_api_key', 'owner_phone', 'connector_connection', 'connector_recovery'] as const) {
      expect(await store.getSecret(session.bindingId, name)).toBeUndefined();
    }
    expect((await h.setup.view((await store.getSetupSession(session.id))!)).step).toBe('disconnected');
  });

  it('waits for transient messaging cleanup before revoking its authorization', async () => {
    let release: (() => void) | undefined;
    let blocking = false;
    let hookStarted = false;
    const h = harness({ voice: true, hooks: { bindingChanged: async () => {
      if (!blocking) return;
      hookStarted = true;
      await new Promise<void>(resolve => { release = resolve; });
    } } });
    const session = await ready(h);
    blocking = true;
    const pending = h.setup.disconnect(session.bindingId);
    await vi.waitFor(() => expect(hookStarted).toBe(true));
    expect((await h.store.getBinding(session.bindingId))!.state).toBe('disconnected');
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke')).toHaveLength(0);
    expect(await h.store.getSecret(session.bindingId, 'chert_api_key')).toBeDefined();
    release!();
    await pending;
    expect(h.chert.find('POST', '/api/v1/connectors', 'revoke')).toHaveLength(1);
    expect(await h.store.getSecret(session.bindingId, 'chert_api_key')).toBeUndefined();
  });

  it('still disconnects when the revoke fails', async () => {
    const h = harness({ voice: true });
    const session = await ready(h);
    h.chert.onCall = call => { if (call.body?.action === 'revoke') throw new Error('network down'); };
    await h.setup.disconnect(session.bindingId);
    expect((await h.store.getBinding(session.bindingId))!.state).toBe('disconnected');
    expect(await h.store.getSecret(session.bindingId, 'nomi_api_key')).toBeUndefined();
  });

  it('counts bindings for the operator without identities beyond binding ids', async () => {
    const h = harness();
    const session = await ready(h);
    const summary = await h.setup.operatorSummary();
    expect(summary.states).toEqual({ setup: 0, ready: 1, needs_attention: 0, disconnected: 0 });
    expect(summary.bindings).toEqual([{ id: session.bindingId, state: 'ready', reason: null }]);
    expect(JSON.stringify(summary)).not.toMatch(/0100|Ava|\+1/);
  });

  it('logs no credential, phone number or code', async () => {
    const h = harness({ voice: true });
    const { session, code } = await atPair(h);
    await h.setup.tryPair(session.bindingId, { id: 'in-1', text: code.code, maskedRecipient: OWNER_MASK, createdAt: h.now() });
    await h.setup.disconnect(session.bindingId);
    const all = h.logs.join('\n');
    expect(h.logs.length).toBeGreaterThan(5);
    expect(all).not.toMatch(CREDENTIAL_PATTERN);
    for (const secret of [NOMI_KEY, OWNER_PHONE, '4155550100', TOKENS.login, TOKENS.apiKey]) expect(all).not.toContain(secret);
    if (/[A-Z]/.test(code.code)) expect(all).not.toContain(code.code);
  });
});

describe('free trial line', () => {
  const latest = async (h: Harness, session: SetupSession) => (await h.store.getSetupSession(session.id))!;
  const viewOf = async (h: Harness, session: SetupSession) => h.setup.view(await latest(h, session));
  const starts = (h: Harness) => h.chert.find('POST', '/api/v1/onboarding');

  it('starts a request, waits for the phone verification, then stores the line and opens the API key step', async () => {
    const h = harness();
    const session = await atTrial(h);
    await h.setup.startTrial(session);
    expect(starts(h)).toHaveLength(1);
    expect(starts(h)[0]).toMatchObject({ auth: `Bearer ${TOKENS.login}`, project: PROJECT, body: {} });
    expect(starts(h)[0]!.idempotency).toMatch(/^nomi-trial-[A-Za-z0-9_-]{43}$/);
    const id = [...h.chert.onboardings.keys()][0]!;
    expect(await viewOf(h, session)).toMatchObject({
      step: 'trial_verify', trial: { verificationUrl: `${CHERT_ORIGIN}/cli/onboarding?session=${id}&project=${PROJECT}`, expiresAt: new Date(ONBOARDING_EXPIRES) },
    });
    // Kept sealed on the session, so a reload resumes it; the line waits for the verification.
    const stored = await latest(h, session);
    expect(stored.onboardingSealed).toBeTruthy();
    expect(stored.onboardingSealed).not.toContain(id);
    expect((await h.store.getBinding(session.bindingId))!.chertLineId).toBeNull();

    await h.setup.pollTrial(await latest(h, session));
    expect((await viewOf(h, session)).step).toBe('trial_verify');
    // Within the poll interval Chert is not asked again.
    h.chert.setOnboardings('ready');
    await h.setup.pollTrial(await latest(h, session));
    expect(h.chert.find('GET', `/api/v1/onboarding/${id}`)).toHaveLength(1);
    expect((await viewOf(h, session)).step).toBe('trial_verify');

    h.advance(TRIAL_POLL_MS);
    await h.setup.pollTrial(await latest(h, session));
    expect(h.chert.find('GET', `/api/v1/onboarding/${id}`)).toHaveLength(2);
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'setup', chertLineId: LINE, lineNumber: LINE_NUMBER });
    expect((await latest(h, session)).onboardingSealed).toBeNull();
    expect(await viewOf(h, session)).toMatchObject({ step: 'chert_key', trial: null, notice: null });
    // From here setup runs as for a project that had a line.
    await h.setup.setChertApiKey(session, TOKENS.apiKey);
    expect((await viewOf(h, session)).step).toBe('nomi_key');
  });

  it('moves on at once when Chert answers the start with a verified request', async () => {
    const h = harness();
    const session = await atTrial(h);
    // A request made earlier with the same key (for example before a lost answer) was verified meanwhile.
    h.chert.dropAnswer = call => call.path === '/api/v1/onboarding';
    expect((await refusal(h.setup.startTrial(session))).message).toBe(SAY.chertUnreachable);
    h.chert.dropAnswer = () => false;
    h.chert.setOnboardings('complete');
    await h.setup.startTrial(await latest(h, session));
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ chertLineId: LINE, lineNumber: LINE_NUMBER });
    expect((await viewOf(h, session)).step).toBe('chert_key');
  });

  it('keeps one idempotency key across a refusal, a lost answer and a second click', async () => {
    const h = harness();
    const session = await atTrial(h);
    h.chert.onboardingRefusal = { status: 503, code: 'shared_no_capacity' };
    expect((await refusal(h.setup.startTrial(session))).message).toBe(TRIAL_SAY.noCapacity);
    h.chert.onboardingRefusal = null;
    let dropped = 0;
    h.chert.dropAnswer = call => call.path === '/api/v1/onboarding' && (dropped += 1) === 1;
    expect((await refusal(h.setup.startTrial(await latest(h, session)))).message).toBe(SAY.chertUnreachable);
    // Chert made the request; only its answer was lost.
    expect(h.chert.onboardings.size).toBe(1);
    await h.setup.startTrial(await latest(h, session));
    await h.setup.startTrial(await latest(h, session));
    const keys = starts(h).map(c => c.idempotency);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
    expect(h.chert.onboardings.size).toBe(1);
    expect((await viewOf(h, session)).step).toBe('trial_verify');
    // Another setup session has its own key.
    const other = harness();
    await other.setup.startTrial(await atTrial(other));
    expect(other.chert.find('POST', '/api/v1/onboarding')[0]!.idempotency).not.toBe(keys[0]);
  });

  it('shows one plain, self-serve sentence for each refusal, and a general one for anything else', async () => {
    const cases: Array<[number, string, string]> = [
      [402, 'shared_trial_exhausted', TRIAL_SAY.exhausted],
      [402, 'trial_exhausted', TRIAL_SAY.exhausted],
      [409, 'shared_project_has_dedicated_line', TRIAL_SAY.dedicated],
      [503, 'shared_no_capacity', TRIAL_SAY.noCapacity],
      [503, 'shared_trial_unconfigured', TRIAL_SAY.unconfigured],
      [503, 'shared_pool_unavailable', TRIAL_SAY.poolUnavailable],
      [409, 'shared_allocation_unavailable', TRIAL_SAY.allocationBusy],
      [403, 'shared_trial_auth_required', TRIAL_SAY.confirmEmail],
      [403, 'onboarding_forbidden', TRIAL_SAY.role],
      [401, 'unauthorized', TRIAL_SAY.signIn],
      [400, 'something_new', TRIAL_SAY.failed],
      [422, 'constructor', TRIAL_SAY.failed],
    ];
    const h = harness();
    const session = await atTrial(h);
    for (const [status, code, sentence] of cases) {
      h.chert.onboardingRefusal = { status, code };
      const error = await refusal(h.setup.startTrial(await latest(h, session)));
      expect(error.code).toBe('trial_refused');
      expect(error.message).toBe(sentence);
    }
    for (const sentence of Object.values(TRIAL_SAY)) {
      expect(sentence).not.toMatch(/contact|support|reach out|we set|sets up|[\u2013\u2014]/i);
    }
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ state: 'setup', chertLineId: null });
    expect((await viewOf(h, session)).step).toBe('trial_line');
  });

  it('refuses a trial line for a project with a dedicated line', async () => {
    const h = harness();
    // A dedicated line is usable, but the project has no Shared allocation.
    h.chert.allowance = { shared: false, plan: null };
    h.chert.onboardingRefusal = { status: 409, code: 'shared_project_has_dedicated_line' };
    const session = await signedIn(h);
    expect((await viewOf(h, session)).step).toBe('trial_line');
    const error = await refusal(h.setup.startTrial(session));
    expect(error).toMatchObject({ code: 'trial_refused', message: TRIAL_SAY.dedicated, status: 409 });
    expect(await h.store.getBinding(session.bindingId)).toMatchObject({ chertLineId: null });
    expect((await viewOf(h, session)).step).toBe('trial_line');
  });

  it('restarts an expired or cancelled request with a new key', async () => {
    const h = harness();
    const session = await atTrial(h);
    await h.setup.startTrial(session);
    h.chert.setOnboardings('expired');
    await h.setup.pollTrial(await latest(h, session));
    expect(await viewOf(h, session)).toMatchObject({ step: 'trial_line', notice: SAY.trialEnded, trial: null });

    await h.setup.startTrial(await latest(h, session));
    const [first, second] = starts(h).map(c => c.idempotency);
    expect(second).not.toBe(first);
    expect(h.chert.onboardings.size).toBe(2);
    expect(await viewOf(h, session)).toMatchObject({ step: 'trial_verify', notice: null });

    // Chert answers a repeated start with the request it cancelled: the person is asked to start again, with a new key.
    h.chert.setOnboardings('cancelled');
    expect((await refusal(h.setup.startTrial(await latest(h, session)))).message).toBe(SAY.trialEnded);
    expect(starts(h)[2]!.idempotency).toBe(second);
    await h.setup.startTrial(await latest(h, session));
    expect(new Set(starts(h).map(c => c.idempotency)).size).toBe(3);

    // A request still waiting when it runs out is offered again without asking Chert, then gets a new key.
    h.advance(Date.parse(ONBOARDING_EXPIRES) - h.now().getTime());
    expect((await viewOf(h, session)).step).toBe('trial_line');
    await h.setup.startTrial(await latest(h, session));
    expect(new Set(starts(h).map(c => c.idempotency)).size).toBe(4);
  });

  it('offers a new request when Chert no longer knows the waiting one', async () => {
    const h = harness();
    const session = await atTrial(h);
    await h.setup.startTrial(session);
    h.chert.onboardings.clear();
    await h.setup.pollTrial(await latest(h, session));
    expect(await viewOf(h, session)).toMatchObject({ step: 'trial_line', notice: SAY.trialEnded });
  });

  it('waits with a sentence while the verified line is not online, then moves on', async () => {
    const h = harness();
    const session = await atTrial(h);
    await h.setup.startTrial(session);
    h.chert.lines[0].status = 'offline';
    h.chert.setOnboardings('ready');
    await h.setup.pollTrial(await latest(h, session));
    expect(await viewOf(h, session)).toMatchObject({ step: 'trial_verify', notice: SAY.trialLineOffline });
    expect((await h.store.getBinding(session.bindingId))!.chertLineId).toBeNull();
    h.chert.lines[0].status = 'available';
    h.advance(TRIAL_POLL_MS);
    await h.setup.pollTrial(await latest(h, session));
    expect(await viewOf(h, session)).toMatchObject({ step: 'chert_key', notice: null });
  });

  it('keeps a person who signs in again during the verification on the verification', async () => {
    const h = harness();
    const session = await atTrial(h);
    await h.setup.startTrial(session);
    // The fake lists the trial line from the start of the request, before the phone is verified.
    expect(h.chert.lines).toHaveLength(1);
    const again = await h.setup.startSignIn(await latest(h, session));
    expect(again.id).toBe(session.id);
    h.chert.login = 'approved';
    const result = await h.setup.pollSignIn(again);
    expect(result.status).toBe('approved');
    if (result.status !== 'approved') return;
    expect(result.session.id).toBe(session.id);
    expect((await h.store.getBinding(session.bindingId))!.chertLineId).toBeNull();
    expect((await viewOf(h, session)).step).toBe('trial_verify');
  });

  it('never keeps a verification link on another origin', async () => {
    const h = harness();
    const session = await atTrial(h);
    h.chert.verificationOrigin = 'https://elsewhere.example';
    expect((await refusal(h.setup.startTrial(session))).message).toBe(TRIAL_SAY.failed);
    expect(await viewOf(h, session)).toMatchObject({ step: 'trial_line', trial: null });
  });

  it('opens no trial step for a project that has a line, nor before the sign-in', async () => {
    const h = harness();
    const session = await signedIn(h);
    expect((await refusal(h.setup.startTrial(session))).code).toBe('wrong_step');
    const fresh = await h.setup.startSignIn(undefined);
    expect((await refusal(h.setup.startTrial(fresh))).code).toBe('wrong_step');
    expect(h.chert.find('POST', '/api/v1/onboarding')).toHaveLength(0);
  });

  it('logs no credential, phone number or verification link', async () => {
    const h = harness();
    const session = await atTrial(h);
    h.chert.onboardingRefusal = { status: 503, code: 'shared_no_capacity' };
    await refusal(h.setup.startTrial(session));
    h.chert.onboardingRefusal = null;
    await h.setup.startTrial(await latest(h, session));
    h.chert.setOnboardings('ready');
    await h.setup.pollTrial(await latest(h, session));
    const all = h.logs.join('\n');
    expect(all).toContain('setup_trial_line_ready');
    expect(all).toContain('shared_no_capacity');
    expect(all).not.toMatch(CREDENTIAL_PATTERN);
    for (const secret of [TOKENS.login, LINE_NUMBER, '6505550123', '/cli/onboarding', 'nomi-trial-']) expect(all).not.toContain(secret);
  });
});

describe('a session that signs in again to a paired binding', () => {
  const NOMI_KEY_2 = '66666666-6666-4666-8666-666666666666';
  const msg = (id: string, text: string | null, mask: string | null = OWNER_MASK, at?: Date) => ({ id, text, maskedRecipient: mask, createdAt: at ?? new Date() });

  it('sees the status and may disconnect, but changes no key, Nomi or phone until it proves the phone', async () => {
    const h = harness({ voice: true });
    const first = await ready(h);
    const again = await signedInAgain(h);
    expect(again.bindingId).toBe(first.bindingId);
    expect(again.phoneVerifiedAt).toBeNull();
    expect(await h.setup.view(again)).toMatchObject({ step: 'status', limited: true });
    expect(await h.setup.view((await h.store.getSetupSession(first.id))!)).toMatchObject({ step: 'status', limited: false });
    const before = await h.store.getBinding(first.bindingId);
    const nomiCalls = h.nomi.calls.length;
    h.nomi.keys.add(NOMI_KEY_2);
    for (const attempt of [h.setup.setNomiKey(again, NOMI_KEY_2), h.setup.setChertApiKey(again, TOKENS.apiKey), h.setup.nomis(again)]) {
      const error = await refusal(attempt);
      expect(error).toMatchObject({ code: 'phone_unproven', status: 403, message: SAY.phoneUnproven });
    }
    await h.store.updateBinding(first.bindingId, { state: 'needs_attention', reason: 'nomi_missing' });
    expect((await refusal(h.setup.chooseNomi(again, NOMI_B))).code).toBe('phone_unproven');
    expect((await refusal(h.setup.setPhone(again, '+1 415 555 0199'))).code).toBe('wrong_step');
    expect((await refusal(h.setup.newPairingCode(again))).code).toBe('wrong_step');
    expect(h.nomi.calls.length).toBe(nomiCalls);
    expect(await h.secrets.get(first.bindingId, 'nomi_api_key')).toBe(NOMI_KEY);
    expect(await h.secrets.get(first.bindingId, 'owner_phone')).toBe(OWNER_PHONE);
    expect(await h.store.getBinding(first.bindingId)).toMatchObject({ nomiId: before!.nomiId, ownerLast4: '0100' });
    // Only the chosen Nomi's avatar shows.
    expect(await h.setup.avatar(again, NOMI_B)).toBeUndefined();
    expect(await h.setup.avatar(again, NOMI_A)).toBeDefined();
  });

  it('proves the phone with a fresh code texted from the paired phone, in any case, once', async () => {
    const h = harness();
    const first = await ready(h);
    const again = await signedInAgain(h);
    const code = await h.setup.newConfirmCode(again);
    expect(code.code).toMatch(new RegExp(`^[${PAIRING_ALPHABET}]{6}$`));
    expect(code).toMatchObject({ ownerLast4: '0100', lineNumber: LINE_NUMBER });
    expect(code.expiresAt.getTime()).toBe(h.now().getTime() + PAIRING_TTL_MS);
    const stored = (await h.store.getSetupSession(again.id))!;
    expect(stored.pairingDigest).toBe(h.sealer.digest(code.code, 'pairing'));
    expect(JSON.stringify(stored)).not.toContain(code.code);
    expect(await h.setup.view(stored)).toMatchObject({ limited: true, pairing: { active: true } });

    const wrong = [...code.code].map(ch => (ch === 'A' ? 'B' : 'A')).join('');
    expect(await h.setup.tryConfirm(first.bindingId, msg('c1', wrong))).toBe(false);
    expect(await h.setup.tryConfirm(first.bindingId, msg('c2', code.code, '•••9999'))).toBe(false);
    expect(await h.setup.tryConfirm(first.bindingId, msg('c3', code.code, null))).toBe(false);
    expect(await h.setup.tryConfirm(first.bindingId, msg('c4', null))).toBe(false);
    expect(await h.setup.tryConfirm(first.bindingId, msg('c5', 'hello there friend'))).toBe(false);
    expect((await h.store.getSetupSession(again.id))!.phoneVerifiedAt).toBeNull();

    expect(await h.setup.tryConfirm(first.bindingId, msg('c6', `  ${code.code.toLowerCase()} `))).toBe(true);
    const proven = (await h.store.getSetupSession(again.id))!;
    expect(proven.phoneVerifiedAt?.getTime()).toBe(h.now().getTime());
    expect(proven.pairingDigest).toBeNull();
    // The loop may offer the same text again; a new text with the spent code proves nothing.
    expect(await h.setup.tryConfirm(first.bindingId, msg('c6', code.code))).toBe(true);
    expect(await h.setup.tryConfirm(first.bindingId, msg('c7', code.code))).toBe(false);
    expect(await h.setup.view(proven)).toMatchObject({ step: 'status', limited: false });
    h.nomi.keys.add(NOMI_KEY_2);
    await h.setup.setNomiKey(proven, NOMI_KEY_2);
    expect(await h.secrets.get(first.bindingId, 'nomi_api_key')).toBe(NOMI_KEY_2);
    // A session that proved the phone needs no code.
    expect((await refusal(h.setup.newConfirmCode(proven))).code).toBe('wrong_step');
    expect((await refusal(h.setup.newConfirmCode((await h.store.getSetupSession(first.id))!))).code).toBe('wrong_step');
  });

  it('refuses an expired code, a code of another binding, and a confirmation code as a pairing code', async () => {
    const h = harness();
    const first = await ready(h);
    const again = await signedInAgain(h);
    const code = await h.setup.newConfirmCode(again);
    expect(await h.setup.tryConfirm('99999999-9999-4999-8999-999999999999', msg('x1', code.code))).toBe(false);
    expect(await h.setup.tryPair(first.bindingId, msg('x2', code.code))).toBe(false);
    h.advance(PAIRING_TTL_MS + 1);
    expect(await h.setup.tryConfirm(first.bindingId, msg('x3', code.code))).toBe(false);
    expect((await h.store.getSetupSession(again.id))!.phoneVerifiedAt).toBeNull();
    const fresh = await h.setup.newConfirmCode(again);
    expect(await h.setup.tryConfirm(first.bindingId, msg('x4', fresh.code))).toBe(true);
  });

  it('still knows a live code after a restart, once the page asks again', async () => {
    const h = harness();
    const first = await ready(h);
    const again = await signedInAgain(h);
    const code = await h.setup.newConfirmCode(again);
    const restarted = new SetupService({
      store: h.store, secrets: h.secrets, sealer: h.sealer, control: h.control, config: h.config, log: h.log, hooks: { bindingChanged: () => {} },
      clock: h.now, nomi: apiKey => new NomiClient({ apiKey, origin: NOMI_ORIGIN, fetch: h.nomi.fetch }),
    });
    expect(await restarted.tryConfirm(first.bindingId, msg('r1', code.code))).toBe(false);
    await restarted.view((await h.store.getSetupSession(again.id))!);
    expect(await restarted.tryConfirm(first.bindingId, msg('r2', code.code))).toBe(true);
  });

  it('reads the texts itself for a binding that needs attention, at most every two seconds', async () => {
    const h = harness();
    const first = await ready(h);
    await h.store.updateBinding(first.bindingId, { state: 'needs_attention', reason: 'nomi_key_invalid' });
    const again = await signedInAgain(h);
    const code = await h.setup.newConfirmCode(again);
    const reads = () => h.chert.find('GET', '/api/v1/shared-messages').length;
    const before = reads();
    h.chert.messages = [
      { id: 'other', line_id: LINE, direction: 'inbound', masked_recipient: '•••9999', text: code.code, created_at: h.now().toISOString() },
      { id: 'out', line_id: LINE, direction: 'outbound', masked_recipient: OWNER_MASK, text: code.code, created_at: h.now().toISOString() },
    ];
    await h.setup.pollConfirm((await h.store.getSetupSession(again.id))!);
    expect(reads()).toBe(before + 1);
    expect((await h.store.getSetupSession(again.id))!.phoneVerifiedAt).toBeNull();
    h.chert.messages.unshift({ id: 'mine', line_id: LINE, direction: 'inbound', masked_recipient: OWNER_MASK, text: code.code, created_at: h.now().toISOString() });
    await h.setup.pollConfirm((await h.store.getSetupSession(again.id))!);
    expect(reads()).toBe(before + 1);
    h.advance(TRIAL_POLL_MS);
    await h.setup.pollConfirm((await h.store.getSetupSession(again.id))!);
    expect(reads()).toBe(before + 2);
    const proven = (await h.store.getSetupSession(again.id))!;
    expect(proven.phoneVerifiedAt).not.toBeNull();
    await h.setup.setNomiKey(proven, NOMI_KEY);
    expect(await h.store.getBinding(first.bindingId)).toMatchObject({ state: 'ready', reason: null });
  });

  it('may replace a Chert API key that stopped working, since then no text can prove the phone', async () => {
    const h = harness();
    const first = await ready(h);
    await h.store.updateBinding(first.bindingId, { state: 'needs_attention', reason: 'chert_key_invalid' });
    const again = await signedInAgain(h);
    await h.setup.setChertApiKey(again, TOKENS.apiKey);
    expect(await h.store.getBinding(first.bindingId)).toMatchObject({ state: 'ready', reason: null });
    // Once it works again, any other change waits for the phone.
    expect((await refusal(h.setup.setChertApiKey(again, TOKENS.apiKey))).code).toBe('phone_unproven');
  });
});

describe('owner notices', () => {
  const NOMI_KEY_2 = '66666666-6666-4666-8666-666666666666';
  const CHERT_KEY_2 = `ftk_${'M'.repeat(64)}`;
  const notices = (h: Harness) => h.chert.find('POST', '/api/v1/shared-messages').filter(c => !String(c.body.text).startsWith('Paired with'));

  it('texts the owner when the Nomi, the Nomi key or the Chert key changes, and on disconnect, naming no key', async () => {
    const h = harness({ voice: true });
    const session = await ready(h);
    h.nomi.keys.add(NOMI_KEY_2);
    h.chert.apiKeys.set(CHERT_KEY_2, 200);

    // The same key again changes nothing.
    await h.setup.setNomiKey(session, NOMI_KEY);
    await h.setup.setChertApiKey(session, TOKENS.apiKey);
    expect(notices(h)).toHaveLength(0);

    await h.setup.setNomiKey(session, NOMI_KEY_2);
    await h.store.updateBinding(session.bindingId, { state: 'needs_attention', reason: 'nomi_missing' });
    await h.setup.chooseNomi(session, NOMI_B);
    await h.setup.setChertApiKey(session, CHERT_KEY_2);
    await h.setup.disconnect(session.bindingId);

    const sent = notices(h);
    expect(sent.map(c => c.body.text)).toEqual([
      'Chert: The Nomi API key of your Nomi link on this line was replaced. If you did not do this, open http://localhost:8080 to check it.',
      'Chert: Bo now answers your texts and calls on this line. If you did not choose this, open http://localhost:8080 to check it.',
      'Chert: The Chert API key of your Nomi link on this line was replaced. If you did not do this, open http://localhost:8080 to check it.',
      'Chert: Your Nomi was disconnected from this line, so texts and calls here no longer reach it. To link it again, open http://localhost:8080.',
    ]);
    for (const call of sent) {
      expect(call.body).toMatchObject({ line_id: LINE, recipient: OWNER_PHONE });
      expect(call.project).toBe(PROJECT);
      expect(call.idempotency).toMatch(/^nomi-change-[A-Za-z0-9_-]{20,}$/);
      expect(JSON.stringify(call.body)).not.toMatch(CREDENTIAL_PATTERN);
      for (const secret of [NOMI_KEY, NOMI_KEY_2]) expect(JSON.stringify(call.body)).not.toContain(secret);
    }
    expect(new Set(sent.map(c => c.idempotency)).size).toBe(sent.length);
    expect(await h.store.getSecret(session.bindingId, 'chert_api_key')).toBeUndefined();
  });

  it('sends with the new Chert key when the old one no longer works', async () => {
    const h = harness();
    const session = await ready(h);
    h.chert.apiKeys.set(CHERT_KEY_2, 200);
    h.chert.apiKeys.set(TOKENS.apiKey, 401);
    await h.store.updateBinding(session.bindingId, { state: 'needs_attention', reason: 'chert_key_invalid' });
    await h.setup.setChertApiKey(session, CHERT_KEY_2);
    const sent = notices(h);
    expect(sent.at(-1)!.auth).toBe(`Bearer ${CHERT_KEY_2}`);
    expect(sent.at(-1)!.body.text).toContain('Chert API key');
  });

  it('texts no one for a setup that was never paired', async () => {
    const h = harness();
    const { session } = await atPair(h);
    await h.setup.disconnect(session.bindingId);
    expect(h.chert.find('POST', '/api/v1/shared-messages')).toHaveLength(0);
  });
});

describe('call voice selection', () => {
  it('saves an allowed voice, preserves Automatic by default and refuses unknown voices', async () => {
    const h = harness(); const session = await atPhone(h);
    expect((await h.store.getBinding(session.bindingId))!.voiceChoice).toBeNull();
    await h.setup.chooseVoice(session, 'ash');
    expect((await h.setup.view(session)).voiceChoice).toBe('ash');
    await expect(h.setup.chooseVoice(session, 'invented')).rejects.toMatchObject({ code: 'voice_invalid' });
    expect((await h.store.getBinding(session.bindingId))!.voiceChoice).toBe('ash');
    await h.setup.chooseVoice(session, 'automatic');
    expect((await h.store.getBinding(session.bindingId))!.voiceChoice).toBeNull();
  });
  it('requires the paired phone proof to change voice after signing in again', async () => {
    const h = harness(); const session = await ready(h);
    const again = await signedInAgain(h);
    await expect(h.setup.chooseVoice(again, 'alloy')).rejects.toBeInstanceOf(SetupError);
    await h.setup.chooseVoice(session, 'alloy');
    expect((await h.store.getBinding(session.bindingId))!.voiceChoice).toBe('alloy');
  });
});
