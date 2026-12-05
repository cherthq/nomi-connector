import { REPLAY_PATH, REPLAY_SDK } from './replay.js';
import { type Analytics, type AnalyticsEvent } from '../analytics.js';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import type { Config } from '../config.js';
import { SAY, SetupError, type SetupService } from '../core/setup.js';
import type { Logger } from '../log.js';
import { compactSummary, type Ops } from '../ops.js';
import type { Sealer } from '../seal.js';
import type { SetupSession } from '../store/types.js';
import { ASSET_CACHE, ASSETS } from './assets.js';
import { StartLimiter, type StartLimits } from './limit.js';
import { renderNotFound, renderServerError, renderPage } from './pages.js';

/**
 * The connector's own web page: setup, status, disconnect, avatars, health and readiness checks, and read-only operator
 * routes.
 *
 * The browser holds one signed, HttpOnly, SameSite=Lax cookie with the setup session id (Secure when the origin is
 * https). Every POST must come from this origin (its Origin header) and carry the session's form token. The pages post
 * with fetch(), because a plain form post under `Referrer-Policy: no-referrer` carries `Origin: null`.
 */

export interface WebDeps {
  setup: SetupService;
  sealer: Sealer;
  config: Config;
  log: Logger;
  clock?: () => Date;
  /** Readiness and the operator's activity counts. Without it `/readyz` answers 503 and the operator view has bindings only. */
  ops?: Ops;
  analytics?: Analytics;
  /** Limits on starting a sign-in; the defaults suit one process. */
  startLimits?: Partial<StartLimits>;
}

export type AppEnv = { Variables: { nonce: string } };

export const MAX_POST_BYTES = 8 * 1024;
const FOREIGN = 'This request did not come from this page. Reload the page and try again.';
const BROKEN = 'Something went wrong. Try again in a moment.';
export const START_LIMITED = 'Too many sign-ins were started from here. Wait a minute, then try again.';

/**
 * The client a sign-in start is counted for: the first address of `x-forwarded-for`, which the platform's proxy sets,
 * else the socket's own address.
 */
function clientAddress(c: Context<AppEnv>): string {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded.slice(0, 64);
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export function createApp(deps: WebDeps): Hono<AppEnv> {
  const { setup, sealer, config, log, ops, analytics } = deps;
  const app = new Hono<AppEnv>();
  const secure = config.publicOrigin.startsWith('https://');
  const cookieName = secure ? '__Host-nomi_setup' : 'nomi_setup';
  const signingKey = sealer.signingKey();
  const now = () => deps.clock?.() ?? new Date();
  const starts = new StartLimiter(deps.startLimits, () => now().getTime());

  const sign = (id: string) => createHmac('sha256', signingKey).update(`nomi-setup-session\u0000${id}`).digest('base64url');
  const idFromCookie = (value: string | undefined): string | undefined => {
    if (!value || value.length > 200) return undefined;
    const dot = value.lastIndexOf('.');
    if (dot <= 0) return undefined;
    const id = value.slice(0, dot);
    const expected = Buffer.from(sign(id));
    const given = Buffer.from(value.slice(dot + 1));
    return expected.length === given.length && timingSafeEqual(expected, given) ? id : undefined;
  };
  const sessionFrom = async (c: Context<AppEnv>): Promise<SetupSession | undefined> => {
    const id = idFromCookie(getCookie(c, cookieName));
    return id ? setup.openSession(id) : undefined;
  };
  const writeCookie = (c: Context<AppEnv>, session: SetupSession) => {
    const maxAge = Math.max(60, Math.floor((session.expiresAt.getTime() - now().getTime()) / 1000));
    setCookie(c, cookieName, `${session.id}.${sign(session.id)}`, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge });
  };
  const clearCookie = (c: Context<AppEnv>) => setCookie(c, cookieName, '', { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 0 });
  const sameOrigin = (c: Context<AppEnv>) => c.req.header('origin') === config.publicOrigin;

  const visitorCookie = secure ? '__Host-nomi_visitor' : 'nomi_visitor';
  const optOutCookie = secure ? '__Host-nomi_no_analytics' : 'nomi_no_analytics';
  const analyticsLimits = new StartLimiter({ clientBurst: 20, clientPerMinute: 30, globalBurst: 100, globalPerMinute: 600 }, () => now().getTime());
  const allowedAnalytics = (c: Context<AppEnv>) => Boolean(analytics) && c.req.header('dnt') !== '1' && c.req.header('sec-gpc') !== '1'
    && !getCookie(c, optOutCookie) && !/bot|crawler|spider|curl|python|httpx|headless|wget|hngine|drakma|^ruby$/i.test(c.req.header('user-agent') ?? '');
  const visitorSign = (value: string) => createHmac('sha256', signingKey).update(`nomi-analytics\u0000${value}`).digest('base64url');
  const visitorFrom = (c: Context<AppEnv>): string | undefined => {
    if (!allowedAnalytics(c)) return undefined;
    const value = getCookie(c, visitorCookie);
    if (!value || value.length > 150) return undefined;
    const [id, expires, sig] = value.split('.');
    if (!id || !/^[0-9a-f-]{36}$/.test(id) || !expires || !sig || Number(expires) <= now().getTime()) return undefined;
    const a = Buffer.from(visitorSign(`${id}.${expires}`)), b = Buffer.from(sig);
    return a.length === b.length && timingSafeEqual(a,b) ? id : undefined;
  };
  const track = (c: Context<AppEnv>, event: AnalyticsEvent) => {
    const id = visitorFrom(c); if (id) analytics?.record(id,event);
  };
  const trackView = (c: Context<AppEnv>, view: Awaited<ReturnType<SetupService['view']>>) => {
    if(view.managedAuthorization&&view.state==='setup'&&view.ownerLast4)track(c,'phone');
    if (view.step === 'status') track(c, view.limited ? 'existing' : 'complete');
    else if (view.step !== 'start' && view.step !== 'signin' && view.step !== 'disconnected') {
      track(c,'signed_in');
      if (view.step === 'trial_line' || view.step === 'trial_verify') track(c,view.step);
    }
  };
  const actionEvents: Record<string, AnalyticsEvent> = {
    '/setup/start':'started', '/setup/chert-key':'chert_key', '/setup/nomi-key':'nomi_key',
    '/setup/nomi':'chosen', '/setup/phone':'phone',
  };
  const errorEvents: Record<string, AnalyticsEvent> = {
    '/setup/start':'error_start', '/setup/trial-line':'error_trial_line', '/setup/chert-key':'error_chert_key',
    '/setup/nomi-key':'error_nomi_key', '/setup/nomi':'error_nomi', '/setup/phone':'error_phone', '/setup/pair-code':'error_pair_code',
  };

  const failure = (c: Context<AppEnv>, error: unknown) => {
    const event = errorEvents[c.req.path]; if (event) track(c,event);
    if (error instanceof SetupError) {
      log.info('web_refused', { path: c.req.path, code: error.code });
      return c.json({ ok: false, error: error.message }, error.status);
    }
    log.error('web_error', { path: c.req.path, error });
    return c.json({ ok: false, error: BROKEN }, 500);
  };

  const readForm = async (c: Context<AppEnv>): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    try {
      const body = await c.req.parseBody();
      for (const [name, value] of Object.entries(body)) if (typeof value === 'string') out[name] = value;
    } catch {
      /* an unreadable body is an empty form */
    }
    return out;
  };

  // Security headers on every response, a fresh nonce for each page.
  app.use('*', async (c, next) => {
    const nonce = randomBytes(16).toString('base64');
    c.set('nonce', nonce);
    await next();
    const headers = c.res.headers;
    headers.set('Content-Security-Policy', [
      "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`, "img-src 'self'", `connect-src 'self'${config.replay ? " " + config.replay.host + " " + config.replay.host.replace(".i.posthog.com", "-assets.i.posthog.com") : ""}`, "media-src 'self'",
      "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
    ].join('; '));
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'no-store');
    if (secure) headers.set('Strict-Transport-Security', 'max-age=31536000');
  });

  const limit = bodyLimit({ maxSize: MAX_POST_BYTES, onError: c => c.json({ ok: false, error: 'That request was too large.' }, 413) });
  app.use('*', async (c, next) => (c.req.method === 'POST' ? limit(c, next) : next()));

  app.notFound(c => c.html(renderNotFound(c.get('nonce') ?? ''), 404));
  app.onError((error, c) => {
    log.error('web_error', { path: c.req.path, error });
    return c.req.method === 'GET' && !c.req.path.endsWith('.json')
      ? c.html(renderServerError(c.get('nonce') ?? ''), 500)
      : c.json({ ok: false, error: BROKEN }, 500);
  });

  /** Liveness for the platform: the process answers. Cheap on purpose; it touches no store and no service. */
  app.get('/healthz', c => c.json({ ok: true }));

  /** Readiness: the store answers a trivial query in time. 503 otherwise, and when no check is wired. */
  app.get('/readyz', async c => {
    const readiness = ops ? await ops.ready() : { ok: false, store: 'error' as const };
    return c.json(readiness, readiness.ok ? 200 : 503);
  });

  /** The pages' own files, such as the Chert logo. Each URL carries a digest of the bytes, so a year of caching is safe. */
  for (const [path, asset] of ASSETS) app.get(path, c => {
    return c.body(asset.bytes, 200, { 'Content-Type': asset.contentType, 'Cache-Control': ASSET_CACHE });
  });

  app.get(REPLAY_PATH, c => config.replay ? c.body(REPLAY_SDK, 200, { 'Content-Type':'text/javascript', 'Cache-Control':ASSET_CACHE }) : c.notFound());

  app.get('/', async c => {
    if (c.req.query('analytics') === 'off') setCookie(c, optOutCookie, '1', { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 30 * 86_400 });
    const measure = allowedAnalytics(c) && c.req.query('analytics') !== 'off';
    if (measure && !visitorFrom(c)) {
      const value = `${randomUUID()}.${now().getTime() + 30 * 86_400_000}`;
      setCookie(c, visitorCookie, `${value}.${visitorSign(value)}`, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 30 * 86_400 });
    }
    const session = await sessionFrom(c);
    const view = await setup.view(session);
    let nomis: Array<{ id: string; name: string }> | undefined;
    let nomisError: string | null = null;
    if (session && (view.step === 'choose' || (view.step === 'status' && view.reason === 'nomi_missing' && !view.limited))) {
      try {
        nomis = await setup.nomis(session);
      } catch (error) {
        nomisError = error instanceof SetupError ? error.message : 'Your Nomis could not be listed. Try again in a moment.';
      }
    }
    if (session) writeCookie(c, session);
    else if (getCookie(c, cookieName) !== undefined) clearCookie(c);
    return c.html(renderPage({
      publicOrigin: config.publicOrigin, analytics: measure, replay: measure ? config.replay : undefined,
      view, nonce: c.get('nonce'), csrf: session ? setup.csrfToken(session) : '', chertOrigin: config.chertOrigin, now: now(), nomis, nomisError,
    }));
  });

  /** Browser confirmation only: no DOM, form values, referrer URLs, IP addresses or user agents are stored. */
  app.post('/analytics/event', async c => {
    if (!analytics || !sameOrigin(c)) return c.body(null,404);
    const id = visitorFrom(c);
    if (!id || !analyticsLimits.take(id)) return c.body(null,204);
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('event' in body)
      || (body.event !== 'view' && body.event !== 'engaged')) return c.body(null,400);
    analytics.record(id,body.event);
    if (body.event === 'view') {
      try { trackView(c, await setup.view(await sessionFrom(c), { limits: false })); }
      catch { log.warn('analytics_view_failed'); }
    }
    return c.body(null,204);
  });

  /**
   * The page polls this while it waits: for Chert's approval of the sign-in, for the phone verification of a trial line,
   * for the pairing text, or for the text that confirms the paired phone. `limited` is present while it is not confirmed.
   */
  app.get('/setup/status.json', async c => {
    let session = await sessionFrom(c);
    if (!session) return c.json({ step: 'start' });
    if (session.deviceCodeSealed) {
      const result = await setup.pollSignIn(session);
      const id = result.status === 'approved' ? result.session.id : session.id;
      session = await setup.openSession(id);
      if (!session) return c.json({ step: 'start' });
    } else if (session.onboardingSealed) {
      await setup.pollTrial(session);
      // The poll may have ended the request or stored the line: answer from the session as it is now.
      session = await setup.openSession(session.id);
      if (!session) return c.json({ step: 'start' });
    } else if (session.pairingDigest && !session.phoneVerifiedAt) {
      await setup.pollConfirm(session);
      session = await setup.openSession(session.id);
      if (!session) return c.json({ step: 'start' });
    }
    writeCookie(c, session);
    const view = await setup.view(session, { limits: false });
    trackView(c,view);
    return c.json({ step: view.step, state: view.state, reason: view.reason, calls: view.calls, ...(view.limited ? { limited: true } : {}) });
  });

  /**
   * Starts (or restarts) Chert's browser sign-in. The only POST that may arrive without a session, so it is limited per
   * client and for everyone together before it makes a binding or asks Chert for anything.
   */
  app.post('/setup/start', async c => {
    if (!sameOrigin(c)) return c.json({ ok: false, error: FOREIGN }, 403);
    if (!starts.take(clientAddress(c))) {
      log.warn('setup_start_limited');
      c.header('Retry-After', String(starts.retryAfterSeconds));
      return c.json({ ok: false, error: START_LIMITED }, 429);
    }
    const current = await sessionFrom(c);
    if (current && !setup.checkCsrf(current, c.req.header('x-csrf-token'))) return c.json({ ok: false, error: FOREIGN }, 403);
    try {
      const session = await setup.startSignIn(current);
      writeCookie(c, session);
      track(c,'started');
      return c.json({ ok: true });
    } catch (error) {
      return failure(c, error);
    }
  });

  type Step = (session: SetupSession, form: Record<string, string>) => Promise<Record<string, unknown> | void>;
  const step = (path: string, handler: Step) => app.post(path, async c => {
    if (!sameOrigin(c)) return c.json({ ok: false, error: FOREIGN }, 403);
    const session = await sessionFrom(c);
    if (!session) return c.json({ ok: false, error: SAY.sessionEnded }, 401);
    if (!setup.checkCsrf(session, c.req.header('x-csrf-token'))) return c.json({ ok: false, error: FOREIGN }, 403);
    const form = await readForm(c);
    try {
      const extra = await handler(session, form);
      const event = actionEvents[path]; if (event) track(c,event);
      return c.json({ ok: true, ...(extra ?? {}) });
    } catch (error) {
      return failure(c, error);
    }
  });

  const pairingAnswer = (code: { code: string; expiresAt: Date; ownerLast4: string | null }) => ({
    code: code.code, last4: code.ownerLast4, expiresAt: code.expiresAt.toISOString(),
    minutes: Math.max(1, Math.round((code.expiresAt.getTime() - now().getTime()) / 60_000)),
  });

  step('/setup/trial-line', async session => { await setup.startTrial(session); });
  step('/setup/chert-key', async (session, form) => { await setup.setChertApiKey(session, form.key ?? ''); });
  step('/setup/nomi-key', async (session, form) => { await setup.setNomiKey(session, form.key ?? ''); });
  step('/setup/nomi', async (session, form) => { await setup.chooseNomi(session, form.nomiId ?? '', form.voiceChoice); });
  step('/setup/voice', async (session, form) => { await setup.chooseVoice(session, form.voiceChoice ?? ''); });
  step('/setup/phone', async (session, form) => pairingAnswer(await setup.setPhone(session, form.phone ?? '')));
  step('/setup/pair-code', async session => pairingAnswer(await setup.newPairingCode(session)));
  step('/setup/confirm-code', async session => pairingAnswer(await setup.newConfirmCode(session)));
  step('/setup/recheck', async session => { await setup.recheckCalls(session); });
  step('/disconnect', async session => { await setup.disconnect(session.bindingId); });

  /** A Nomi's avatar, fetched with the person's saved key and cached on the server. The key never reaches the browser. */
  app.get('/avatar/:nomiId', async c => {
    const session = await sessionFrom(c);
    if (!session) return c.body(null, 404);
    const avatar = await setup.avatar(session, c.req.param('nomiId'));
    if (!avatar) return c.body(null, 404);
    return c.body(new Uint8Array(avatar.bytes), 200, { 'Content-Type': avatar.contentType });
  });

  /**
   * The operator routes exist only for the right bearer token: without `OPERATOR_TOKEN`, or with any other header, they
   * answer 404 like an unknown path. Both sides are hashed first, so the comparison takes the same time for any input.
   */
  const operator = (c: Context<AppEnv>): boolean => {
    const token = config.operatorToken;
    if (!token) return false;
    const given = createHash('sha256').update(c.req.header('authorization') ?? '').digest();
    const expected = createHash('sha256').update(`Bearer ${token}`).digest();
    return timingSafeEqual(given, expected);
  };

  /**
   * Counts for the operator: bindings by state and reason (with binding ids), and, when wired, texts, replies and calls
   * of the last 24 hours, the running work and the process. Counts and codes only.
   */
  app.get('/operator/bindings', async c => {
    if (!operator(c)) return c.notFound();
    const bindings = await setup.operatorSummary();
    return c.json(ops ? { ...bindings, ...(await ops.activity()) } : bindings);
  });

  /** The same counts in short form, without binding ids. */
  app.get('/operator/summary', async c => {
    if (!operator(c) || !ops) return c.notFound();
    const [bindings, activity] = await Promise.all([setup.operatorSummary(), ops.activity()]);
    return c.json(compactSummary(bindings, activity));
  });

  app.get('/operator/analytics', async c => {
    if (!operator(c) || !analytics) return c.notFound();
    return c.json(await analytics.report());
  });

  return app;
}
