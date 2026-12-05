/**
 * A local gallery of every setup step and status state, rendered by the real page code with sample data. It needs no
 * Chert, Nomi or database: the forms answer with a preview refusal, except the phone and pairing forms, which answer
 * with a sample code so the pairing view can be tried.
 *
 * Run: node scripts/preview-pages.ts [port]
 * It listens on 127.0.0.1 (a free port unless one is given) and prints the address. Add ?theme=dark or ?theme=light to
 * a page to fix its theme; without it the page follows the system and its own switch.
 *
 * The page sources are TypeScript with parameter properties, which Node's type stripping does not run, so they load
 * through Vite's module runner (Vite comes with Vitest).
 */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { runnerImport } from 'vite';
import type { Limits, SetupView } from '../src/core/setup.js';
import type * as AssetsModule from '../src/web/assets.js';
import type * as PagesModule from '../src/web/pages.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const load = async <T>(path: string): Promise<T> =>
  (await runnerImport<T>(fileURLToPath(new URL(path, import.meta.url)), { root, configFile: false, logLevel: 'silent' })).module;
/** Loads the page code again for each page, so an edit shows on reload without restarting the preview. */
const loadPages = () => load<typeof PagesModule>('../src/web/pages.ts');
const { ASSETS } = await load<typeof AssetsModule>('../src/web/assets.ts');

/* Sample data: fictional numbers (555 01xx), sample Nomis, dates relative to now. */

const now = new Date();
const days = (n: number) => new Date(now.getTime() + n * 24 * 60 * 60_000);
const LINE = '+1 415 555 0142';
const LAST4 = '0137';
const PAIR_CODE = 'K7QP4M';
const AVA = { id: 'ava', name: 'Ava' };
const NOMIS = [AVA, { id: 'juniper', name: 'Juniper' }, { id: 'theo', name: 'Theo' }, { id: 'marguerite', name: 'Marguerite' }];
const TRIAL: Limits = { plan: 'trial', trial: true, minutesLeft: null, dailyMinutes: null, trialMinutesLeft: 25, trialEndsAt: days(14) };
const SHARED: Limits = { plan: 'shared', trial: false, minutesLeft: 42, dailyMinutes: 60, trialMinutesLeft: null, trialEndsAt: null };

const view = (patch: Partial<SetupView>): SetupView => ({
  step: 'start', notice: null, voice: true, voiceChoice: null, signIn: null, trial: null, lineNumber: null, ownerLast4: null, nomi: null,
  pairing: { active: false, expiresAt: null }, state: null, reason: null, calls: 'unavailable', loginExpiresAt: null, limits: null,
  ...patch,
});
const setup = (patch: Partial<SetupView>) => view({ state: 'setup', lineNumber: LINE, ...patch });
const status = (patch: Partial<SetupView>) => view({
  step: 'status', state: 'ready', calls: 'on', lineNumber: LINE, ownerLast4: LAST4, nomi: AVA, loginExpiresAt: days(26), limits: SHARED, ...patch,
});

/** Shows the pairing code as the page does after the phone form answers. */
const withCode = (html: string) => html
  .replace('<div id="pair-live" hidden>', '<div id="pair-live">')
  .replace('<p class="code" id="pair-code" aria-live="polite"></p>', `<p class="code" id="pair-code" aria-live="polite">${PAIR_CODE}</p>`)
  .replace('<div data-hide-on-code>', '<div data-hide-on-code hidden>')
  .replace(/data-poll="\d+"/, 'data-poll="0"');

/** Shows a refused form as the page does after the answer. */
const withError = (message: string) => (html: string) => html
  .replace('<p class="error" role="alert"></p>', `<p class="error" role="alert">${message}</p>`)
  .replace('required aria-describedby', 'required aria-invalid="true" aria-describedby');

interface Sample {
  id: string;
  label: string;
  view: SetupView;
  nomis?: typeof NOMIS;
  nomisError?: string;
  transform?: (html: string) => string;
}

const SAMPLES: Sample[] = [
  {id:'simple-start',label:'Simple signup',view:view({simpleSignup:true})},
  {id:'simple-nomi',label:'Simple: Nomi key',view:setup({step:'nomi_key',managedAuthorization:true,ownerLast4:LAST4})},
  {id:'simple-choose',label:'Simple: choose Nomi',view:setup({step:'choose',managedAuthorization:true,ownerLast4:LAST4}),nomis:NOMIS},
  {id:'simple-status',label:'Simple: connected',view:status({managedAuthorization:true,loginExpiresAt:null})},
  {id:'simple-reconnect',label:'Simple: reconnect',view:status({managedAuthorization:true,loginExpiresAt:null,state:'needs_attention',reason:'chert_key_invalid',calls:'unavailable'})},
  { id: 'start', label: 'Start', view: view({}) },
  { id: 'start-texts', label: 'Start, texts only', view: view({ voice: false }) },
  { id: 'start-notice', label: 'Start with a notice', view: view({ notice: 'The sign-in code ran out. Sign in again for a new one.' }) },
  {
    id: 'signin', label: '1. Approve on Chert',
    view: setup({ step: 'signin', lineNumber: null, signIn: { userCode: 'WQ7R-K4ZD', url: 'https://app.trychert.com/cli/login?code=WQ7R-K4ZD', expiresAt: new Date(now.getTime() + 9 * 60_000), intervalMs: 5000 } }),
  },
  { id: 'trial-line', label: '1. Free trial line', view: setup({ step: 'trial_line', lineNumber: null }) },
  {
    id: 'trial-verify', label: '1. Verify the phone',
    view: setup({ step: 'trial_verify', lineNumber: null, trial: { verificationUrl: 'https://app.trychert.com/cli/onboarding?session=preview', expiresAt: null } }),
  },
  { id: 'chert-key', label: '2. Chert API key', view: setup({ step: 'chert_key' }) },
  { id: 'chert-key-error', label: '2. Chert API key, refused', view: setup({ step: 'chert_key' }), transform: withError('That is not a Chert project API key. It starts with ftk_.') },
  { id: 'nomi-key', label: '3. Connect Nomi', view: setup({ step: 'nomi_key', limits: TRIAL }) },
  { id: 'choose', label: '4. Choose your Nomi', view: setup({ step: 'choose', limits: TRIAL }), nomis: NOMIS, transform: html => html.replace('value="ava" required>', 'value="ava" required checked>') },
  { id: 'choose-error', label: '4. Nomis not listed', view: setup({ step: 'choose', limits: TRIAL }), nomisError: 'Nomi did not answer. Try again in a moment.' },
  { id: 'phone', label: '5. Your phone', view: setup({ step: 'phone', nomi: AVA, limits: TRIAL }) },
  { id: 'pair', label: '5. Pair, no code yet', view: setup({ step: 'pair', nomi: AVA, ownerLast4: LAST4, limits: TRIAL }) },
  { id: 'pair-code', label: '5. Pair, code shown', view: setup({ step: 'pair', nomi: AVA, ownerLast4: LAST4, limits: TRIAL }), transform: withCode },
  { id: 'status', label: 'Status, ready', view: status({}) },
  { id: 'status-texts', label: 'Status, texts only', view: status({ voice: false, calls: 'off' }) },
  { id: 'status-ending', label: 'Status, sign-in ends soon', view: status({ loginExpiresAt: days(4) }) },
  { id: 'status-nomi-key', label: 'Attention: Nomi key', view: status({ state: 'needs_attention', reason: 'nomi_key_invalid', calls: 'unavailable' }) },
  { id: 'status-nomi-missing', label: 'Attention: Nomi missing', view: status({ state: 'needs_attention', reason: 'nomi_missing', calls: 'unavailable' }), nomis: NOMIS.slice(1) },
  { id: 'status-login', label: 'Attention: sign-in ended', view: status({ state: 'needs_attention', reason: 'chert_login_expired', calls: 'unavailable', loginExpiresAt: days(-2) }) },
  { id: 'status-chert-key', label: 'Attention: Chert key', view: status({ state: 'needs_attention', reason: 'chert_key_invalid', calls: 'unavailable' }) },
  { id: 'status-unavailable', label: 'Attention: line unavailable', view: status({ reason: 'line_unavailable', calls: 'unavailable' }) },
  { id: 'status-taken', label: 'Attention: line held', view: status({ reason: 'line_taken', calls: 'held_elsewhere' }) },
  { id: 'disconnected', label: 'Disconnected', view: view({ step: 'disconnected', state: 'disconnected' }) },
];

/* Sample avatars: a soft painted portrait for each Nomi but one, which shows the initial instead. */

const AVATARS: Record<string, [string, string, string, string, string]> = {
  ava: ['#f4c7a1', '#c96f53', '#f1d3bd', '#5a3b2e', '#2f4d6b'],
  juniper: ['#b9d7c9', '#4f8a7b', '#e8c4a6', '#2d2a26', '#7a4f8f'],
  marguerite: ['#d9c8ee', '#7a62b5', '#f0cfb5', '#9a5b2c', '#c2603d'],
};

function avatarSvg(id: string): string | undefined {
  const colors = AVATARS[id];
  if (!colors) return undefined;
  const [a, b, skin, hair, shirt] = colors;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="96" height="96" fill="url(#g)"/>
<path d="M14 98c3-21 17-31 34-31s31 10 34 31z" fill="${shirt}"/><circle cx="48" cy="40" r="17" fill="${skin}"/>
<path d="M29 41c-2-17 7-27 19-27s21 9 19 27c-3-9-9-14-19-14s-16 5-19 14z" fill="${hair}"/></svg>`;
}

/* Server */

const byId = new Map(SAMPLES.map(sample => [sample.id, sample]));

function render(pages: typeof PagesModule, sample: Sample, nonce: string, theme: string | null): string {
  let html = pages.renderPage({
    publicOrigin: 'https://connector.example.com',
    view: sample.view, nonce, csrf: 'preview', chertOrigin: 'https://app.trychert.com', now, nomis: sample.nomis, nomisError: sample.nomisError ?? null,
  });
  if (sample.transform) html = sample.transform(html);
  if (theme === 'dark' || theme === 'light') {
    // A fixed theme wins over one remembered from the page's own switch.
    html = html.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`).replace("localStorage.getItem('nomi-theme')", 'null');
  }
  return html;
}

/** The app's policy, without frame-ancestors, so the gallery can frame the pages. */
const policy = (nonce: string) => [
  "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`, "img-src 'self'", "connect-src 'self'", "media-src 'self'",
  "form-action 'self'", "base-uri 'none'",
].join('; ');

function gallery(): string {
  const cards = SAMPLES.map(sample => `<li><div class="frame"><iframe src="/p/${sample.id}" title="${sample.label}" loading="lazy" tabindex="-1"></iframe></div>
<p><a href="/p/${sample.id}">${sample.label}</a> <a class="t" href="/p/${sample.id}?theme=light">light</a> <a class="t" href="/p/${sample.id}?theme=dark">dark</a></p></li>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nomi connector pages</title><style>
body{margin:0;padding:32px;background:#ebe9e4;color:#1a1917;font:15px/1.5 system-ui,sans-serif}
h1{margin:0 0 4px;font-size:28px;letter-spacing:-.02em}p.lead{margin:0 0 24px;color:#5d5a54}
ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:24px}
.frame{width:100%;aspect-ratio:1440/900;overflow:hidden;border-radius:12px;border:1px solid #cdc9c0;background:#fff;position:relative}
iframe{position:absolute;top:0;left:0;width:1440px;height:900px;border:0;transform-origin:0 0;transform:scale(var(--s,.25));pointer-events:none}
li p{margin:8px 0 0}a{color:#2a5b8e}.t{margin-left:8px;font-size:13px}
</style></head><body><h1>Nomi connector pages</h1><p class="lead">Every step and state, rendered with sample data. Open one to use it at full size.</p>
<ul>${cards}</ul>
<script>for (const f of document.querySelectorAll('.frame')) new ResizeObserver(([e]) => f.style.setProperty('--s', String(e.contentRect.width / 1440))).observe(f);</script>
</body></html>`;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

/**
 * Pages side by side at phone width, for example /d?p=start:light,pair-code:dark&w=390. Each frame is a real viewport,
 * so the phone layout applies even when the browser window cannot be made that narrow.
 */
function devices(url: URL): string {
  const width = Math.min(1200, Math.max(280, Number(url.searchParams.get('w') ?? 390) || 390));
  const frames = (url.searchParams.get('p') ?? 'start').split(',').slice(0, 4).map(entry => {
    const [id = 'start', theme = ''] = entry.split(':');
    const src = `/p/${encodeURIComponent(id)}${theme ? `?theme=${encodeURIComponent(theme)}` : ''}`;
    const label = escapeHtml(`${byId.get(id)?.label ?? id}${theme ? `, ${theme}` : ''}`);
    return `<figure><iframe src="${src}" title="${label}"></iframe><figcaption>${label}</figcaption></figure>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Phone width</title><style>
body{margin:0;padding:16px;background:#d9d6cf;font:13px/1.4 system-ui,sans-serif;color:#3d3b37;display:flex;gap:20px;justify-content:center;align-items:flex-start}
figure{margin:0}iframe{display:block;width:${width}px;height:calc(100vh - 56px);border:0;border-radius:18px;background:#fff;box-shadow:0 10px 30px rgb(0 0 0 / 18%)}
figcaption{margin-top:8px;text-align:center}
</style></head><body>${frames}</body></html>`;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function sampleFromReferer(req: IncomingMessage): Sample | undefined {
  const referer = req.headers.referer;
  if (!referer) return undefined;
  const id = /\/p\/([a-z-]+)/.exec(new URL(referer).pathname)?.[1];
  return id ? byId.get(id) : undefined;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;
  if (req.method === 'POST') {
    req.resume();
    if (path === '/setup/phone' || path === '/setup/pair-code') {
      json(res, 200, { ok: true, code: PAIR_CODE, last4: LAST4, minutes: 15, expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString() });
    } else {
      json(res, 409, { ok: false, error: 'This is a preview. Nothing was saved.' });
    }
    return;
  }
  if (path === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(gallery());
    return;
  }
  if (path === '/d') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(devices(url));
    return;
  }
  if (path === '/setup/status.json') {
    // The page polls while it waits; answer with its own step so it stays put (a shown code moves phone to pair).
    const step = sampleFromReferer(req)?.view.step ?? 'start';
    json(res, 200, { step: step === 'phone' ? 'pair' : step });
    return;
  }
  const asset = ASSETS.get(path);
  if (asset) {
    res.writeHead(200, { 'Content-Type': asset.contentType, 'Cache-Control': 'no-cache' });
    res.end(asset.bytes);
    return;
  }
  const avatar = /^\/avatar\/([a-z]+)$/.exec(path);
  if (avatar) {
    const svg = avatarSvg(avatar[1]!);
    res.writeHead(svg ? 200 : 404, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache' });
    res.end(svg ?? '');
    return;
  }
  const nonce = randomBytes(16).toString('base64');
  const page = /^\/p\/([a-z-]+)$/.exec(path);
  const sample = page ? byId.get(page[1]!) : undefined;
  let pages: typeof PagesModule;
  try {
    pages = await loadPages();
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`The page code did not load:\n${error instanceof Error ? error.stack : String(error)}`);
    return;
  }
  const html = sample ? render(pages, sample, nonce, url.searchParams.get('theme')) : pages.renderNotFound(nonce);
  res.writeHead(sample ? 200 : 404, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': policy(nonce), 'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
});

const port = Number(process.argv[2] ?? 0);
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  console.log(`Preview: http://127.0.0.1:${actual}/  (${SAMPLES.length} pages; Ctrl+C stops it)`);
});
