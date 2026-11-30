import { normalizePhone } from '../chert/control.js';
import type { Limits, SetupView } from '../core/setup.js';
import type { AttentionReason } from '../store/types.js';

/**
 * Server-rendered pages: no framework, one small inline script (allowed by a nonce), no outside assets. Nothing here
 * renders a key, a full phone number or a message. Every sentence is self-serve.
 */

export interface PageInput {
  view: SetupView;
  nonce: string;
  /** The session's form token; empty without a session. */
  csrf: string;
  chertOrigin: string;
  now: Date;
  /** The picker's Nomis (choose step, or a Nomi gone missing). */
  nomis?: Array<{ id: string; name: string }>;
  /** Why the picker could not list the Nomis. */
  nomisError?: string | null;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value: string): string => value.replace(/[&<>"']/g, ch => ESCAPES[ch]!);

const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const formatDate = (date: Date): string => dateFormat.format(date);

const minutesUntil = (date: Date, now: Date) => Math.max(1, Math.ceil((date.getTime() - now.getTime()) / 60_000));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The address to text or call: the number in E.164 form, or an Apple Account email. Undefined when it is neither. */
export function dialable(lineNumber: string | null): string | undefined {
  if (!lineNumber) return undefined;
  const phone = normalizePhone(lineNumber);
  if (phone) return phone;
  return /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[A-Za-z]{2,}$/.test(lineNumber) ? lineNumber : undefined;
}

/** Getting a trial line is part of the Chert step: only a project without a usable line sees it. */
const STEP_NUMBER: Partial<Record<SetupView['step'], number>> = {
  signin: 1, trial_line: 1, trial_verify: 1, chert_key: 2, nomi_key: 3, choose: 4, phone: 5, pair: 5,
};

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f4f1;--card:#fff;--text:#1c1c1e;--muted:#5d6166;--line:#e2e0db;--accent:#2a5b8e;--on-accent:#fff;
--soft:#eef3f8;--ok:#2d6a3e;--warn:#7a4d00;--warn-bg:#fff5df;--error:#a1261d;--focus:#2a5b8e}
@media (prefers-color-scheme:dark){:root{--bg:#111214;--card:#1b1c1f;--text:#ececed;--muted:#a2a6ad;--line:#2d2f33;--accent:#8db8e6;--on-accent:#0c1a28;
--soft:#1d2733;--ok:#8fd19e;--warn:#f0c46c;--warn-bg:#2a2315;--error:#ff9a90;--focus:#8db8e6}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,sans-serif;font-size:16px;line-height:1.5}
main{max-width:30rem;margin:0 auto;padding:24px 16px 48px}
.brand{font-size:.875rem;color:var(--muted);margin:0 0 12px;letter-spacing:.01em}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px 20px}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 8px}
h2{font-size:1rem;margin:24px 0 8px}
p{margin:0 0 12px}
a{color:var(--accent)}
.step{font-size:.8125rem;color:var(--muted);margin:0 0 6px;text-transform:uppercase;letter-spacing:.06em}
.lead{color:var(--muted)}
.small{font-size:.875rem;color:var(--muted)}
ol,ul{padding-left:1.25rem;margin:0 0 12px}
li{margin:4px 0}
label{display:block;font-weight:600;margin:16px 0 6px}
input[type=password],input[type=tel],input[type=text]{width:100%;font:inherit;padding:12px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text)}
input:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
button,.button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 18px;margin:16px 8px 0 0;border-radius:10px;border:1px solid var(--line);
background:var(--card);color:var(--text);font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.quiet{background:transparent}
.danger{color:var(--error);border-color:var(--error);background:transparent}
button[disabled]{opacity:.6;cursor:progress}
.error{color:var(--error);margin:8px 0 0;min-height:0}
.error:empty{display:none}
.notice{background:var(--warn-bg);color:var(--warn);border-radius:10px;padding:12px;margin:0 0 16px}
.code{font-family:ui-monospace,monospace;font-size:2rem;font-weight:700;letter-spacing:.12em;margin:8px 0 12px}
.status{color:var(--muted);font-size:.9375rem}
.box{background:var(--soft);border-radius:12px;padding:12px 14px;margin:16px 0 0}
.box h2{margin-top:0}
.attention{background:var(--warn-bg);border-radius:12px;padding:14px;margin:16px 0}
.attention p{color:var(--text)}
.attention strong{color:var(--warn)}
fieldset{border:0;padding:0;margin:8px 0 0}
.nomi{display:flex;align-items:center;gap:12px;font-weight:500;margin:8px 0;padding:10px 12px;border:1px solid var(--line);border-radius:12px;cursor:pointer}
.nomi:has(input:checked){border-color:var(--accent);background:var(--soft)}
.avatar{position:relative;display:inline-flex;align-items:center;justify-content:center;width:48px;height:48px;flex:none;border-radius:50%;
background:var(--soft);color:var(--accent);font-weight:700;overflow:hidden}
.avatar::before{content:attr(data-initial)}
.avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.avatar.large{width:64px;height:64px;font-size:1.5rem}
.head{display:flex;align-items:center;gap:14px;margin:0 0 8px}
.head h1{margin:0}
.state{margin:0;font-weight:600}
.state.ok{color:var(--ok)}
.state.warn{color:var(--warn)}
.number{font-size:1.5rem;font-weight:700;margin:4px 0 0;word-break:break-all}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:16px 0 0}
dt{color:var(--muted)}
dd{margin:0}
details{border-top:1px solid var(--line);padding:12px 0 0;margin:12px 0 0}
summary{cursor:pointer;font-weight:600;min-height:32px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);border:0}
[hidden]{display:none!important}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

const SCRIPT = `
(() => {
  const meta = document.querySelector('meta[name="csrf-token"]');
  const token = meta ? meta.getAttribute('content') : '';
  let timer;
  const poll = async () => {
    timer = undefined;
    try {
      const res = await fetch('/setup/status.json', { credentials: 'same-origin', cache: 'no-store' });
      const body = await res.json();
      if (body.step !== document.body.dataset.step) { location.reload(); return; }
    } catch (error) { /* try again on the next round */ }
    schedule();
  };
  const schedule = () => {
    const every = Number(document.body.dataset.poll || 0);
    if (every > 0 && !timer) timer = setTimeout(poll, every);
  };
  const showCode = body => {
    const live = document.getElementById('pair-live');
    if (!live) { location.reload(); return; }
    document.getElementById('pair-code').textContent = body.code;
    const sms = document.getElementById('pair-sms');
    if (sms && sms.dataset.to) sms.setAttribute('href', 'sms:' + sms.dataset.to + '?&body=' + encodeURIComponent(body.code));
    const last4 = document.getElementById('pair-last4');
    if (last4 && body.last4) last4.textContent = body.last4;
    const minutes = document.getElementById('pair-minutes');
    if (minutes && body.minutes) minutes.textContent = String(body.minutes);
    for (const el of document.querySelectorAll('[data-hide-on-code]')) el.hidden = true;
    live.hidden = false;
    document.body.dataset.step = 'pair';
    document.body.dataset.poll = '3000';
    schedule();
  };
  for (const form of document.querySelectorAll('form[data-post]')) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const alert = form.querySelector('[role="alert"]');
      const button = form.querySelector('button[type="submit"]');
      if (alert) alert.textContent = '';
      if (button) button.disabled = true;
      try {
        const res = await fetch(form.dataset.post, {
          method: 'POST', body: new URLSearchParams(new FormData(form)), credentials: 'same-origin', cache: 'no-store',
          referrerPolicy: 'same-origin', headers: { 'x-csrf-token': token || '' },
        });
        let body = {};
        try { body = await res.json(); } catch (error) { body = {}; }
        for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
        if (!res.ok || body.ok !== true) {
          if (alert) alert.textContent = body.error || 'That did not work. Reload the page and try again.';
          return;
        }
        if (body.code) { showCode(body); return; }
        location.reload();
      } catch (error) {
        if (alert) alert.textContent = 'The connection dropped. Try again.';
      } finally {
        if (button) button.disabled = false;
      }
    });
  }
  for (const img of document.querySelectorAll('.avatar img')) {
    const drop = () => img.remove();
    if (img.complete && img.naturalWidth === 0) drop(); else img.addEventListener('error', drop);
  }
  schedule();
})();
`;

function avatar(nomi: { id: string; name: string }, large = false): string {
  const initial = [...nomi.name.trim()][0]?.toUpperCase() ?? 'N';
  return `<span class="avatar${large ? ' large' : ''}" data-initial="${esc(initial)}" aria-hidden="true"><img src="/avatar/${esc(nomi.id)}" alt="" width="${large ? 64 : 48}" height="${large ? 64 : 48}"></span>`;
}

const alertSlot = '<p class="error" role="alert"></p>';

function form(path: string, body: string): string {
  return `<form data-post="${esc(path)}" method="post" action="${esc(path)}" novalidate>${body}${alertSlot}</form>`;
}

function secretField(id: string, label: string, hint: string): string {
  return `<label for="${id}">${esc(label)}</label>
<input id="${id}" name="key" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" required aria-describedby="${id}-hint">
<p class="small" id="${id}-hint">${esc(hint)}</p>`;
}

const chertKeyForm = (button: string) => form('/setup/chert-key',
  `${secretField('chert-key', 'Chert project API key', 'Stored encrypted. This page never shows it again.')}<button type="submit" class="primary">${esc(button)}</button>`);

const nomiKeyForm = (button: string) => form('/setup/nomi-key',
  `${secretField('nomi-key', 'Nomi API key', 'Stored encrypted and used only to talk to your Nomi. This page never shows it again.')}<button type="submit" class="primary">${esc(button)}</button>`);

const signInForm = (label: string, primary = true) => form('/setup/start', `<button type="submit" class="${primary ? 'primary' : 'quiet'}">${esc(label)}</button>`);

function chertKeyHow(chertOrigin: string): string {
  return `<ol>
<li>Open <a href="${esc(chertOrigin)}" target="_blank" rel="noopener noreferrer">Chert</a> and go to the Developer page.</li>
<li>Choose Create API key. Project owners see this button.</li>
<li>Copy the key and paste it here. Chert shows it only once.</li>
</ol>`;
}

const nomiKeyHow = '<p>In the Nomi app, open Profile, then Integrations, and copy your API key.</p>';

function picker(nomis: Array<{ id: string; name: string }>, button: string): string {
  const items = nomis.map((nomi, index) => `<label class="nomi"><input type="radio" name="nomiId" value="${esc(nomi.id)}"${index === 0 ? ' required' : ''}>${avatar(nomi)}<span>${esc(nomi.name)}</span></label>`).join('');
  return form('/setup/nomi', `<fieldset><legend class="sr-only">Your Nomis</legend>${items}</fieldset><button type="submit" class="primary">${esc(button)}</button>`);
}

function limitsBlock(view: SetupView, heading: string): string {
  const limits: Limits | null = view.limits;
  let chert: string;
  if (!limits) {
    chert = 'Chert: your Chert plan’s minutes and limits apply.';
  } else if (limits.trial) {
    const parts = ['Chert: free trial'];
    if (view.voice && limits.trialMinutesLeft !== null) parts.push(`${plural(limits.trialMinutesLeft, 'FaceTime minute', 'FaceTime minutes')} left`);
    if (limits.trialEndsAt) parts.push(`until ${formatDate(limits.trialEndsAt)}`);
    chert = `${parts.join(', ')}.`;
  } else {
    let minutes = '';
    if (view.voice && limits.minutesLeft !== null) {
      minutes = `, ${limits.minutesLeft}${limits.dailyMinutes !== null ? ` of ${limits.dailyMinutes}` : ''} FaceTime minutes left today`;
    }
    chert = `Chert: ${limits.plan === 'shared' ? 'Shared plan' : 'your plan'}${minutes}.`;
  }
  const items = [
    'Nomi: your Nomi plan’s own limits apply, such as how many messages you can send each day and how long each one can be.',
    chert,
    'On a free Chert trial, your Nomi can reply only within 24 hours of the last text from your phone.',
  ];
  if (view.voice) items.push('Calls use minutes from your Chert plan. On calls your Nomi speaks with a connector voice, not the voice from the Nomi app.');
  return `<section class="box" aria-labelledby="limits-h"><h2 id="limits-h">${esc(heading)}</h2><ul>${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul></section>`;
}

function stepLabel(view: SetupView): string {
  const n = STEP_NUMBER[view.step];
  return n ? `<p class="step">Step ${n} of 5</p>` : '';
}

function pairLive(view: SetupView): string {
  const to = dialable(view.lineNumber);
  const line = view.lineNumber ? esc(view.lineNumber) : 'your Chert line';
  return `<div id="pair-live" hidden>
<p>From the phone ending in <strong id="pair-last4">${esc(view.ownerLast4 ?? '')}</strong>, text this code to <strong>${line}</strong>:</p>
<p class="code" id="pair-code" aria-live="polite"></p>
${to ? `<a class="button primary" id="pair-sms" data-to="${esc(to)}" href="sms:${esc(to)}">Open Messages</a>` : ''}
<p class="status" aria-live="polite">Waiting for your text. The code works for <span id="pair-minutes">15</span> minutes. This page moves on by itself.</p>
</div>`;
}

function start(view: SetupView): string {
  const title = view.voice ? 'Text and call your Nomi' : 'Text your Nomi';
  return `<h1>${title}</h1>
<p class="lead">Link the Nomi you already talk to with a Chert line. Then text it in iMessage${view.voice ? ', and call it on FaceTime Audio' : ''}.</p>
<ol>
<li>Sign in with Chert</li>
<li>Add a Chert API key</li>
<li>Connect Nomi</li>
<li>Choose your Nomi</li>
<li>Pair your phone</li>
</ol>
${signInForm('Sign in with Chert')}
<p class="small">You can create a Chert account while you sign in. No Chert line yet? You get a free trial line during setup. Already set up? Sign in to see your Nomi’s status.</p>`;
}

function signIn(view: SetupView, now: Date): string {
  const s = view.signIn!;
  return `${stepLabel(view)}<h1>Approve on Chert</h1>
<p>Open Chert and check that it shows this code:</p>
<p class="code" aria-label="Sign-in code ${esc(s.userCode)}">${esc(s.userCode)}</p>
<a class="button primary" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">Open Chert</a>
<p class="small">Chert asks you to sign in or create an account, and to verify your phone. Approve as an owner or admin of the project.</p>
<p class="status" aria-live="polite">Waiting for approval. The code works for ${plural(minutesUntil(s.expiresAt, now), 'more minute', 'more minutes')}. This page moves on by itself.</p>
${signInForm('Get a new code', false)}`;
}

/** What a trial line is, before the person asks for one. No numbers here: the plan's own minutes show on later steps. */
function trialFacts(view: SetupView): string {
  const items = [
    'A free trial line is for trying your Nomi on Chert.',
    'On a trial, the line replies to your phone only within 24 hours of the last text from that phone.',
    ...(view.voice ? ['Call minutes on a trial are limited.'] : []),
    'Chert asks you to verify your phone by text before the line is yours.',
  ];
  return `<section class="box" aria-labelledby="trial-h"><h2 id="trial-h">About the trial line</h2><ul>${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul></section>`;
}

function trialLine(view: SetupView): string {
  return `${stepLabel(view)}<h1>Get a free trial line</h1>
<p>This Chert project has no line your Nomi can use yet. Get a free trial line for it here.</p>
${trialFacts(view)}
${form('/setup/trial-line', '<button type="submit" class="primary">Get a trial line</button>')}
<p class="small">To use another Chert project, sign in again and choose it.</p>
${signInForm('Sign in again', false)}`;
}

function trialVerify(view: SetupView): string {
  const t = view.trial!;
  return `${stepLabel(view)}<h1>Verify your phone on Chert</h1>
<p>Open Chert and verify your phone there by text. Your trial line is then ready for your Nomi.</p>
<a class="button primary" href="${esc(t.verificationUrl)}" target="_blank" rel="noopener noreferrer">Verify your phone on Chert</a>
<p class="status" aria-live="polite">Waiting for your phone to be verified. This page moves on by itself.</p>`;
}

function chertKey(view: SetupView, chertOrigin: string): string {
  return `${stepLabel(view)}<h1>Add a Chert API key</h1>
<p>This connector reads and sends the texts on your Chert line with a project API key.</p>
${chertKeyHow(chertOrigin)}
${chertKeyForm('Save key')}`;
}

function nomiKey(view: SetupView): string {
  return `${stepLabel(view)}<h1>Connect Nomi</h1>
${nomiKeyHow}
${nomiKeyForm('Connect Nomi')}`;
}

function choose(view: SetupView, nomis: Array<{ id: string; name: string }> | undefined, error: string | null | undefined): string {
  if (error || !nomis?.length) {
    return `${stepLabel(view)}<h1>Choose your Nomi</h1>
<p class="error" role="alert">${esc(error ?? 'Your Nomis could not be listed. Try again in a moment.')}</p>
<p>To use another Nomi account, paste its key.</p>
${nomiKeyHow}
${nomiKeyForm('Connect Nomi')}`;
  }
  return `${stepLabel(view)}<h1>Choose your Nomi</h1>
<p>Texts${view.voice ? ' and calls' : ''} on your Chert line go to the Nomi you choose.</p>
${picker(nomis, 'Use this Nomi')}`;
}

function phoneForm(view: SetupView, button: string): string {
  return form('/setup/phone', `<label for="phone">Your phone number</label>
<input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+1 415 555 0199" required aria-describedby="phone-hint">
<p class="small" id="phone-hint">Include the country code. You will text ${view.voice ? 'and call ' : ''}your Nomi from this phone, and only this phone.</p>
<button type="submit" class="primary">${esc(button)}</button>`);
}

function phone(view: SetupView): string {
  return `${stepLabel(view)}<h1>Pair your phone</h1>
<div data-hide-on-code>
<p>Enter the number of the phone you will text${view.voice ? ' and call' : ''} from. Next you text a short code from it to your Chert line.</p>
${phoneForm(view, 'Get my code')}
</div>
${pairLive(view)}
${limitsBlock(view, 'Before you pair: costs and limits')}`;
}

function pair(view: SetupView): string {
  const line = view.lineNumber ? esc(view.lineNumber) : 'your Chert line';
  const intro = view.pairing.active
    ? `<p>Your code is active. Text it from the phone ending in <strong>${esc(view.ownerLast4 ?? '')}</strong> to <strong>${line}</strong>. Codes are shown only once; if you lost it, get a new one.</p>`
    : `<p>Get a code, then text it from the phone ending in <strong>${esc(view.ownerLast4 ?? '')}</strong> to <strong>${line}</strong>.</p>`;
  return `${stepLabel(view)}<h1>Pair your phone</h1>
<div data-hide-on-code>
${intro}
${form('/setup/pair-code', `<button type="submit" class="primary">${view.pairing.active ? 'Get a new code' : 'Get my code'}</button>`)}
<details><summary>Use a different phone</summary>${phoneForm(view, 'Use this phone')}</details>
</div>
${pairLive(view)}
${limitsBlock(view, 'Before you pair: costs and limits')}`;
}

/** The sentence and the fix for each reason a binding needs the person. */
function attention(view: SetupView, chertOrigin: string, nomis: PageInput['nomis'], nomisError: string | null | undefined): string {
  const reason: AttentionReason | null = view.reason;
  if (!reason) return '';
  const paused = view.state === 'needs_attention';
  const box = (title: string, body: string) => `<section class="attention" aria-labelledby="attention-h"><p id="attention-h"><strong>${esc(title)}</strong></p>${body}</section>`;
  switch (reason) {
    case 'nomi_key_invalid':
      return box('Reconnect Nomi', `<p>Nomi no longer accepts the saved Nomi API key, so your Nomi cannot answer. Paste a current key.</p>${nomiKeyHow}${nomiKeyForm('Save Nomi key')}`);
    case 'nomi_missing': {
      const list = nomis?.length && !nomisError ? picker(nomis, 'Use this Nomi')
        : `<p class="error" role="alert">${esc(nomisError ?? 'Your Nomis could not be listed. Try again in a moment.')}</p>`;
      return box('Choose your Nomi again', `<p>Your chosen Nomi is no longer in your Nomi account. Choose a Nomi to turn texts back on, or paste the key of the account that has it.</p>${list}<details><summary>Paste a Nomi API key</summary>${nomiKeyHow}${nomiKeyForm('Save Nomi key')}</details>`);
    }
    case 'chert_login_expired': {
      const ended = view.loginExpiresAt ? ` on ${formatDate(view.loginExpiresAt)}` : '';
      const effect = paused ? 'to turn your Nomi back on' : 'to keep calls working';
      return box('Sign in with Chert again', `<p>Your Chert sign-in ended${ended}. Sign in again ${effect}.</p>${signInForm('Sign in with Chert')}`);
    }
    case 'chert_key_invalid':
      return box('Add a new Chert API key', `<p>Chert no longer accepts the saved project API key, so texts are paused. Create a new key and paste it here.</p>${chertKeyHow(chertOrigin)}${chertKeyForm('Save key')}`);
    case 'line_unavailable':
      return box('Calls are not available right now', `<p>Your Chert line is not available for calls right now.${paused ? '' : ' Texts still work.'} Check again in a few minutes.</p>${form('/setup/recheck', '<button type="submit" class="primary">Check again</button>')}`);
    case 'line_taken':
      return box('Calls are held by another session', `<p>Another session holds calls on this Chert line, so calls do not reach your Nomi.${paused ? '' : ' Texts still work.'} Once that session ends, check again.</p>${form('/setup/recheck', '<button type="submit" class="primary">Check again</button>')}`);
    default:
      return '';
  }
}

function status(input: PageInput): string {
  const { view, chertOrigin, now } = input;
  const nomi = view.nomi ?? { id: '', name: 'Your Nomi' };
  const to = dialable(view.lineNumber);
  const ready = view.state === 'ready';
  const callsOn = view.voice && view.calls === 'on';
  const actions = ready && to
    ? `<div><a class="button primary" href="sms:${esc(to)}">Text your Nomi</a>${callsOn ? `<a class="button" href="facetime-audio:${esc(to)}">Call your Nomi</a>` : ''}</div>`
    : '';
  const callsText = view.calls === 'on' ? 'On' : view.calls === 'held_elsewhere' ? 'Held by another session on this line' : 'Not available right now';
  let signInFact = '';
  if (view.loginExpiresAt) {
    const ended = view.loginExpiresAt.getTime() <= now.getTime();
    signInFact = `<dt>Chert sign-in</dt><dd>${ended ? 'Ended' : 'Until'} ${esc(formatDate(view.loginExpiresAt))}</dd>`;
  }
  let loginWarning = '';
  if (view.voice && view.loginExpiresAt && view.reason !== 'chert_login_expired') {
    const left = view.loginExpiresAt.getTime() - now.getTime();
    if (left <= 0) loginWarning = `<div class="attention"><p>Your Chert sign-in ended on ${esc(formatDate(view.loginExpiresAt))}. Sign in again to keep calls working.</p>${signInForm('Sign in with Chert')}</div>`;
    else if (left < 7 * 24 * 60 * 60_000) loginWarning = `<p class="small">Your Chert sign-in ends on ${esc(formatDate(view.loginExpiresAt))}. Sign in again before then to keep calls working.</p>`;
  }
  const expect = [
    `Texts from the phone ending in ${view.ownerLast4 ?? ''} go to ${nomi.name}’s main chat in Nomi, and the replies come back as texts.`,
    ...(view.voice ? [`Call this number on FaceTime Audio from the same phone to talk with ${nomi.name}. Texts sent during a call are answered after it ends.`] : []),
    'Photos, group chats and video are not supported. Your Nomi answers your texts; it does not start conversations.',
  ];
  return `<div class="head">${view.nomi ? avatar(nomi, true) : ''}<div><h1>${esc(nomi.name)}</h1>
<p class="state ${ready ? 'ok' : 'warn'}">${ready ? 'Ready' : 'Needs your attention'}</p></div></div>
${attention(view, chertOrigin, input.nomis, input.nomisError)}
${loginWarning}
${view.lineNumber ? `<p class="small">Your Nomi’s number</p><p class="number">${esc(view.lineNumber)}</p>` : ''}
${actions}
<dl>
<dt>Texts</dt><dd>${ready ? 'On' : 'Paused'}</dd>
${view.voice ? `<dt>Calls</dt><dd>${esc(callsText)}</dd>` : ''}
<dt>Phone</dt><dd>Ending in ${esc(view.ownerLast4 ?? '')}</dd>
${signInFact}
</dl>
<section aria-labelledby="expect-h"><h2 id="expect-h">What to expect</h2><ul>${expect.map(i => `<li>${esc(i)}</li>`).join('')}</ul></section>
${limitsBlock(view, 'Costs and limits')}
<section aria-labelledby="manage-h"><h2 id="manage-h">Manage</h2>
<details><summary>Replace the Nomi API key</summary>${nomiKeyHow}${nomiKeyForm('Save Nomi key')}</details>
<details><summary>Replace the Chert API key</summary>${chertKeyHow(chertOrigin)}${chertKeyForm('Save key')}</details>
<details><summary>Sign in with Chert again</summary><p>Renews this connector’s Chert sign-in for another 30 days.</p>${signInForm('Sign in with Chert')}</details>
<details><summary>Disconnect</summary>
<p>Your Nomi stops answering on this line at once, waiting texts are dropped, and this connector deletes your keys and phone number.</p>
<p>Conversations already saved in Nomi stay in Nomi.</p>
${form('/disconnect', '<button type="submit" class="danger">Disconnect now</button>')}
</details>
</section>`;
}

function disconnected(): string {
  return `<h1>Disconnected</h1>
<p>Your Nomi no longer answers on the Chert line, and this connector no longer holds your keys or phone number.</p>
<p>Conversations already saved in Nomi stay in Nomi.</p>
${signInForm('Set up again')}`;
}

function body(input: PageInput): string {
  const { view } = input;
  switch (view.step) {
    case 'signin': return signIn(view, input.now);
    case 'trial_line': return trialLine(view);
    case 'trial_verify': return view.trial ? trialVerify(view) : trialLine(view);
    case 'chert_key': return chertKey(view, input.chertOrigin);
    case 'nomi_key': return nomiKey(view);
    case 'choose': return choose(view, input.nomis, input.nomisError);
    case 'phone': return phone(view);
    case 'pair': return pair(view);
    case 'status': return status(input);
    case 'disconnected': return disconnected();
    default: return start(view);
  }
}

function pollMs(view: SetupView): number {
  if (view.step === 'signin' && view.signIn) return Math.max(2000, view.signIn.intervalMs);
  if (view.step === 'trial_verify') return 3000;
  if (view.step === 'pair' && view.pairing.active) return 3000;
  return 0;
}

function layout(title: string, nonce: string, csrf: string, attrs: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="csrf-token" content="${esc(csrf)}">
<title>${esc(title)}</title>
<style nonce="${esc(nonce)}">${STYLE}</style>
</head>
<body${attrs}>
<main>
<p class="brand">Nomi on Chert</p>
<div class="card">
<noscript><p class="notice">This page needs JavaScript to save each step.</p></noscript>
${content}
</div>
</main>
<script nonce="${esc(nonce)}">${SCRIPT}</script>
</body>
</html>`;
}

export function renderPage(input: PageInput): string {
  const { view } = input;
  const notice = view.notice ? `<p class="notice" role="status">${esc(view.notice)}</p>` : '';
  const title = view.step === 'status' && view.nomi ? `${view.nomi.name} on Chert` : 'Link your Nomi';
  return layout(title, input.nonce, input.csrf, ` data-step="${esc(view.step)}" data-poll="${pollMs(view)}"`, `${notice}${body(input)}`);
}

export function renderNotFound(nonce: string): string {
  return layout('Not found', nonce, '', ' data-step="none" data-poll="0"', '<h1>Not found</h1><p>This page does not exist. <a href="/">Go to the start</a>.</p>');
}
