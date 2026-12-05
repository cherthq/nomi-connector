import { replayScript, type ReplayConfig } from './replay.js';
import { VOICE_CHOICES } from '../voice/voices.js';
import { normalizePhone } from '../chert/control.js';
import type { Limits, SetupView } from '../core/setup.js';
import type { AttentionReason } from '../store/types.js';
import { ASSETS, LOGO, LOGO_SIZE, PREVIEW_IMAGE, PREVIEW_IMAGE_SIZE } from './assets.js';

/**
 * Server-rendered pages: no framework, a nonce'd inline style and script, and only this origin's own files (the Chert
 * logo, the Nomi avatars). Nothing here renders a key, a full phone number or a message. Every sentence is self-serve.
 *
 * The strict policy allows no `style` attributes and no inline handlers, so every look is a class and every behaviour
 * lives in the one script.
 */

export interface PageInput {
  view: SetupView;
  nonce: string;
  /** The session's form token; empty without a session. */
  csrf: string;
  analytics?: boolean;
  replay?: ReplayConfig;
  chertOrigin: string;
  /** Configured public origin, never derived from request headers. */
  publicOrigin: string;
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
const STEPS = 5;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Style                                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Colour tokens. Warm neutral greys, one calm blue for links and focus, a high-contrast ink pill for the action. */
const LIGHT = `color-scheme:light;
--page:#ebe9e4;--surface:#fbfaf7;--raised:#ffffff;--soft:#f3f1ec;--ink:#1a1917;--muted:#5d5a54;
--line:#e4e1da;--line-strong:#cdc9c0;--accent:#2a5b8e;--focus:#2a5b8e;--primary:#1a1917;--primary-hover:#33312d;--on-primary:#fbfaf7;
--ok:#2b6a3c;--ok-soft:#e4efe5;--warn:#754700;--warn-soft:#faf1dd;--warn-line:#ead4a6;--error:#a3261c;--error-soft:#fbeae7;--error-line:#e2b4ad;
--avatar-a:#e6e2f6;--avatar-b:#f7e5d3;--logo:none;--show-moon:block;--show-sun:none;
--shadow:0 1px 2px rgb(26 25 23 / 4%),0 24px 60px -24px rgb(26 25 23 / 18%)`;

const DARK = `color-scheme:dark;
--page:#0b0b0a;--surface:#151513;--raised:#1c1c1a;--soft:#201f1c;--ink:#f2ede3;--muted:#aaa59a;
--line:#2a2926;--line-strong:#403e39;--accent:#8db8e6;--focus:#8db8e6;--primary:#f2ebdd;--primary-hover:#ffffff;--on-primary:#151513;
--ok:#8fd19e;--ok-soft:#18271c;--warn:#efc46f;--warn-soft:#251f13;--warn-line:#4b3d1f;--error:#ff9a8f;--error-soft:#2c1714;--error-line:#5e2b25;
--avatar-a:#2b2842;--avatar-b:#3b2b1f;--logo:invert(1);--show-moon:none;--show-sun:block;
--shadow:0 0 0 1px rgb(255 255 255 / 2%)`;

const STYLE = `
:root{${LIGHT};
--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--serif:ui-serif,"New York","Iowan Old Style",Georgia,serif;
--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
--ease:cubic-bezier(.2,.7,.2,1)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK}}}
:root[data-theme="dark"]{${DARK}}
@supports (interpolate-size:allow-keywords){:root{interpolate-size:allow-keywords}}

*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;min-height:100vh;min-height:100svh;display:flex;align-items:center;justify-content:center;padding:16px;
background:var(--page);color:var(--ink);font:15px/1.5 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
h1,h2,p,ol,ul,dl,dd,fieldset{margin:0}
a{color:var(--accent);text-underline-offset:.18em;text-decoration-thickness:1px}
a:hover{text-decoration-thickness:2px}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
[hidden]{display:none!important}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

/* Frame: the art on the left, the step on the right */
/* On a laptop or desktop the frame is exactly the window's height (within limits): the page never scrolls, the art and
   the bar stay put, and only the step column scrolls when a step is longer than the frame. */
.frame{width:100%;max-width:1020px;height:clamp(520px,calc(100svh - 32px),780px);display:grid;
grid-template-columns:minmax(0,45fr) minmax(0,55fr);grid-template-rows:auto 1fr;grid-template-areas:"art bar" "art main";
padding:8px;background:var(--surface);border:1px solid var(--line);border-radius:26px;box-shadow:var(--shadow);overflow:clip}

/* The art: painted gradients, a glowing chat bubble with a sound wave, film grain */
.art{grid-area:art;position:relative;isolation:isolate;overflow:clip;display:flex;flex-direction:column;justify-content:flex-end;border-radius:19px;color:#fbf6ec;background-color:#1d2257;
background-image:
radial-gradient(58% 40% at 16% 8%,rgb(98 92 230 / 95%),transparent 72%),
radial-gradient(48% 34% at 96% 20%,rgb(236 128 62 / 80%),transparent 70%),
radial-gradient(64% 46% at 4% 70%,rgb(14 138 132 / 92%),transparent 72%),
radial-gradient(70% 42% at 92% 78%,rgb(242 146 70 / 88%),transparent 70%),
radial-gradient(60% 40% at 40% 50%,rgb(56 74 170 / 70%),transparent 75%),
linear-gradient(168deg,#262068 0%,#223a7a 34%,#13606a 64%,#2b2350 100%)}
.art-stage{position:relative;display:flex;flex-direction:column;justify-content:flex-end;height:100%;min-height:0}
.glow{position:absolute;left:50%;top:12%;width:min(78%,370px,calc((100svh - 50px) * .48));height:auto;translate:-50% 0;z-index:0;overflow:visible;
filter:blur(11px) drop-shadow(0 0 34px rgb(255 214 168 / 55%));opacity:.94;animation:drift 16s var(--ease) infinite alternate}
@keyframes drift{from{transform:translate3d(-2.5%,1.5%,0) rotate(-1.5deg)}to{transform:translate3d(2.5%,-2%,0) rotate(1.5deg) scale(1.03)}}
.grain{position:absolute;inset:0;width:100%;height:100%;z-index:2;pointer-events:none;mix-blend-mode:overlay;opacity:.55}
.caption{position:relative;z-index:3;padding:0 30px 30px}
.caption::before{content:"";position:absolute;z-index:-1;inset:-70% -30% -20% -30%;pointer-events:none;
background:radial-gradient(closest-side at 42% 62%,rgb(14 12 32 / 76%),rgb(14 12 32 / 58%) 55%,rgb(14 12 32 / 0%))}
.art-title{font-size:clamp(21px,min(2.2vw,3.5vh),28px);line-height:1.1;font-weight:650;letter-spacing:-.025em;text-wrap:balance}
.art-accent{margin-top:4px;text-wrap:balance;font-family:var(--serif);font-size:clamp(19px,min(2vw,3.2vh),26px);line-height:1.15;font-weight:400;letter-spacing:-.01em;color:#fff1dc}
.art-note{margin-top:12px;font-size:13px;line-height:1.45;color:rgb(251 246 236 / 90%)}

/* Bar: the Chert logo with Nomi, the theme switch */
.bar{grid-area:bar;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 20px 0 clamp(28px,3.4vw,44px)}
.brand{display:flex;align-items:center;gap:12px;min-width:0}
.brand img{display:block;width:auto;height:17px;filter:var(--logo)}
.brand-sep{width:1px;height:17px;background:var(--line-strong)}
.brand-name{font-size:15px;font-weight:500;letter-spacing:-.01em;line-height:1}
.theme{display:inline-grid;place-items:center;width:40px;height:40px;padding:0;border-radius:50%;border:1px solid var(--line);
background:transparent;color:var(--ink);cursor:pointer;transition:background-color .2s,border-color .2s}
.theme:hover{background:var(--soft);border-color:var(--line-strong)}
.theme .moon{display:var(--show-moon)}
.theme .sun{display:var(--show-sun)}

/* Panel: the step */
.panel{grid-area:main;display:flex;flex-direction:column;min-width:0;min-height:0;overflow-y:auto;overscroll-behavior:contain;
scrollbar-width:thin;scrollbar-color:var(--line-strong) transparent;padding:clamp(18px,4vh,36px) clamp(28px,3.4vw,44px) clamp(14px,2.6vh,24px);
-webkit-mask:linear-gradient(to bottom,transparent,#000 14px,#000 calc(100% - 14px),transparent);mask:linear-gradient(to bottom,transparent,#000 14px,#000 calc(100% - 14px),transparent)}
.content{width:100%;max-width:440px}
h1{font-size:clamp(25px,min(2.4vw,4vh),32px);line-height:1.1;font-weight:650;letter-spacing:-.03em;text-wrap:balance}
h2{font-size:15px;line-height:1.3;font-weight:600;letter-spacing:-.01em}
.lead{margin-top:10px;font-size:15.5px;line-height:1.5;color:var(--muted);text-wrap:pretty}
.lead strong,.body strong{color:var(--ink);font-weight:600}
.body{margin-top:12px;text-wrap:pretty}
.hint{margin-top:8px;font-size:13px;line-height:1.5;color:var(--muted);text-wrap:pretty}
.spaced{margin-top:clamp(16px,2.8vh,24px)}
.nowrap{white-space:nowrap}

/* Progress */
.progress{display:flex;align-items:center;gap:12px;margin:0 0 clamp(14px,2.6vh,22px)}
.segments{display:flex;gap:4px}
.segments span{width:20px;height:4px;border-radius:4px;background:var(--line-strong)}
.segments .on{background:var(--ink)}
.step{font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums}

/* Buttons */
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:clamp(16px,2.8vh,24px)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 22px;border-radius:999px;
border:1px solid transparent;font:inherit;font-size:15px;font-weight:600;line-height:1.2;letter-spacing:-.005em;text-decoration:none;
cursor:pointer;transition:background-color .2s,border-color .2s,color .2s,transform .2s var(--ease)}
.btn:active{transform:translateY(1px)}
.btn.primary{background:var(--primary);color:var(--on-primary)}
.btn.primary:hover{background:var(--primary-hover)}
.btn.secondary{background:transparent;color:var(--ink);border-color:var(--line-strong)}
.btn.secondary:hover{background:var(--soft)}
.btn.danger{background:transparent;color:var(--error);border-color:var(--error-line)}
.btn.danger:hover{background:var(--error-soft)}
.btn[disabled]{opacity:.55;cursor:progress}
.btn .i{flex:none;margin-right:-4px}

/* Fields */
.field{margin-top:clamp(16px,2.8vh,22px)}
label{display:block;margin-bottom:6px;font-size:14px;font-weight:600}
select,input[type=password],input[type=tel],input[type=text]{display:block;width:100%;height:44px;padding:0 14px;font:inherit;font-size:16px;
color:var(--ink);background:var(--raised);border:1px solid var(--line-strong);border-radius:12px;transition:border-color .2s}
select:hover,input[type=password]:hover,input[type=tel]:hover,input[type=text]:hover{border-color:var(--muted)}
select:focus-visible,input[type=password]:focus-visible,input[type=tel]:focus-visible,input[type=text]:focus-visible{border-color:var(--focus);outline-offset:1px}
input[aria-invalid=true]{border-color:var(--error)}
input::placeholder{color:var(--muted);opacity:1}
.error{margin-top:8px;font-size:13px;font-weight:500;line-height:1.45;color:var(--error)}
.error:empty{display:none}

/* Lists */
.steps{list-style:none;margin-top:clamp(16px,3vh,26px);padding:0;counter-reset:step}
.steps li{position:relative;display:grid;grid-template-columns:28px minmax(0,1fr);column-gap:14px;padding-bottom:clamp(8px,1.6vh,14px)}
.steps li:last-child{padding-bottom:0}
.steps li::before{counter-increment:step;content:counter(step);grid-row:1 / span 2;position:relative;z-index:1;display:grid;place-items:center;
width:28px;height:28px;border-radius:50%;border:1px solid var(--line-strong);background:var(--surface);font-size:13px;font-weight:600;
font-variant-numeric:tabular-nums}
.steps li:not(:last-child)::after{content:"";position:absolute;left:14px;top:32px;bottom:4px;width:1px;background:var(--line)}
.steps .name{font-weight:600;line-height:28px}
.steps .desc{font-size:13.5px;line-height:1.4;color:var(--muted)}
.howto{list-style:none;margin-top:clamp(14px,2.4vh,20px);padding:0;counter-reset:step;display:grid;gap:10px}
.howto li{position:relative;padding-left:38px;line-height:1.5}
.howto li::before{counter-increment:step;content:counter(step);position:absolute;left:0;top:-1px;display:grid;place-items:center;
width:26px;height:26px;border-radius:50%;background:var(--soft);border:1px solid var(--line);font-size:13px;font-weight:600}
.list{list-style:none;padding:0;display:grid;gap:8px}
.list li{position:relative;padding-left:16px;font-size:13.5px;line-height:1.5;color:var(--muted)}
.list li::before{content:"";position:absolute;left:3px;top:.62em;width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.7}

/* Boxes, notices and attention */
.box{margin-top:clamp(16px,2.8vh,24px);padding:16px 18px;border-radius:16px;background:var(--soft);border:1px solid var(--line)}
.box h2{margin-bottom:8px;font-size:15px}
.notice,.attention{margin:0 0 20px;padding:14px 16px;border-radius:16px;background:var(--warn-soft);border:1px solid var(--warn-line);color:var(--ink)}
.notice{display:flex;gap:12px;align-items:flex-start}
.notice svg,.attention-head svg{flex:none;color:var(--warn)}
.notice svg{margin-top:2px}
.attention{margin:0 0 24px}
.attention-head{display:flex;align-items:center;gap:10px;margin-bottom:8px}
.attention-head h2{font-size:17px}
.attention p{margin-top:8px}
.attention .howto li::before{background:var(--surface);border-color:var(--warn-line)}
.attention .field input{background:var(--surface)}
.attention .acc{border-color:var(--warn-line)}

/* Codes */
.codebox{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:84px;margin-top:20px;padding:14px 14px 14px 24px;
border-radius:18px;background:var(--soft);border:1px solid var(--line)}
.code{font-family:var(--mono);font-size:clamp(28px,6vw,36px);font-weight:600;line-height:1.2;letter-spacing:.14em;
font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.copy{flex:none;min-height:44px;padding:0 16px;font-size:15px;background:var(--surface)}
.copy.done{color:var(--ok);border-color:var(--ok)}
.status{position:relative;margin-top:20px;padding-left:20px;font-size:15px;color:var(--muted)}
.status::before{content:"";position:absolute;left:2px;top:.55em;width:8px;height:8px;border-radius:50%;background:var(--accent);
animation:pulse 1.8s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1)}}

/* Nomi picker */
.nomis{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin-top:24px;padding:0;border:0;min-width:0}
.nomi{position:relative;display:flex;align-items:center;gap:14px;min-height:76px;padding:12px 16px 12px 12px;border:1px solid var(--line-strong);
border-radius:18px;background:var(--raised);cursor:pointer;transition:border-color .2s,box-shadow .2s,background-color .2s}
.nomi:hover{border-color:var(--muted)}
.nomi input{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
.nomi .name{flex:1;min-width:0;font-weight:600;overflow-wrap:anywhere}
.tick{flex:none;display:grid;place-items:center;width:22px;height:22px;border-radius:50%;border:1.5px solid var(--line-strong);color:var(--on-primary);
transition:background-color .2s,border-color .2s}
.tick svg{opacity:0;transition:opacity .2s}
.nomi:has(input:checked){border-color:var(--ink);box-shadow:inset 0 0 0 1px var(--ink)}
.nomi:has(input:checked) .tick{background:var(--ink);border-color:var(--ink)}
.nomi:has(input:checked) .tick svg{opacity:1}
.nomi:has(input:focus-visible){outline:2px solid var(--focus);outline-offset:2px}

/* Avatars */
.avatar{position:relative;display:inline-grid;place-items:center;flex:none;width:48px;height:48px;border-radius:50%;overflow:hidden;
background:linear-gradient(135deg,var(--avatar-a),var(--avatar-b));color:var(--ink);font-size:19px;font-weight:600}
.avatar::before{content:attr(data-initial)}
.avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.avatar.large{width:64px;height:64px;font-size:26px}

/* Status */
.hero{display:flex;align-items:center;gap:16px;margin-bottom:clamp(16px,2.8vh,24px)}
.hero-text{min-width:0}
.hero h1{overflow-wrap:anywhere}
.chip{display:inline-flex;align-items:center;gap:8px;margin-top:6px;padding:4px 11px 4px 9px;border-radius:999px;font-size:13px;font-weight:600;line-height:1.2}
.chip::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
.chip.ok{color:var(--ok);background:var(--ok-soft)}
.chip.warn{color:var(--warn);background:var(--warn-soft)}
.line-label{font-size:13px;color:var(--muted)}
.number{margin-top:2px;font-size:clamp(24px,min(2.6vw,4vh),30px);line-height:1.15;font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums;
overflow-wrap:anywhere}
.facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin-top:clamp(16px,2.8vh,24px);border:1px solid var(--line);border-radius:16px;overflow:hidden}
.facts div{padding:11px 16px;border-top:1px solid var(--line)}
.facts div:nth-child(-n+2){border-top:0}
.facts div:nth-child(even){border-left:1px solid var(--line)}
.facts div:last-child:nth-child(odd){grid-column:1 / -1}
.facts dt{font-size:12.5px;color:var(--muted)}
.facts dd{margin-top:2px;font-size:14.5px;font-weight:600}
.manage-h{margin-top:clamp(22px,4vh,32px);margin-bottom:4px;font-size:18px;letter-spacing:-.015em}

/* Accordions */
.accordion{margin-top:clamp(18px,3.4vh,28px);border-top:1px solid var(--line)}
.manage-h+.accordion{margin-top:8px}
.acc{border-bottom:1px solid var(--line)}
.acc>summary{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:48px;padding:4px 0;cursor:pointer;list-style:none;
font-weight:600;border-radius:10px}
.acc>summary::-webkit-details-marker{display:none}
.acc>summary h2{font-size:15px}
.acc>summary:hover .chev{background:var(--soft);color:var(--ink)}
.acc>summary:focus-visible{outline-offset:4px}
.chev{flex:none;display:grid;place-items:center;width:32px;height:32px;border-radius:50%;color:var(--muted);transition:transform .3s var(--ease),background-color .2s}
.acc[open]>summary .chev{transform:rotate(180deg)}
.acc::details-content{block-size:0;overflow:clip;transition:block-size .32s var(--ease),content-visibility .32s allow-discrete}
.acc[open]::details-content{block-size:auto}
.acc-body{padding:2px 0 18px}
.acc-body>p+p{margin-top:10px}
.acc.minor>summary{font-weight:500}
.acc.danger>summary{color:var(--error)}
.acc.inline{margin-top:24px;border-top:1px solid var(--line)}

/* Notes */
.notes{margin-top:auto;padding-top:clamp(18px,3.4vh,30px)}
.notes-inner{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px 24px;max-width:440px;padding-top:14px;border-top:1px solid var(--line)}
.notes p{font-size:12.5px;line-height:1.5;color:var(--muted);text-wrap:pretty}
.notes strong{color:var(--ink);font-weight:600}

/* Phones and small windows: the art becomes a banner on top */
@media (max-width:859px){
body{display:block;padding:0;background:var(--surface)}
.frame{height:auto;min-height:100vh;min-height:100svh;grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto 1fr;grid-template-areas:"bar" "art" "main";
padding:0;border:0;border-radius:0;box-shadow:none}
.bar{padding:10px 16px}
.art{margin:0 16px;border-radius:20px}
.art-stage{position:relative;height:auto;min-height:212px}
.glow{left:auto;right:5%;top:9%;width:min(44%,190px);translate:none;filter:blur(7px) drop-shadow(0 0 22px rgb(255 214 168 / 50%))}
.caption{padding:0 20px 18px;margin-top:auto}
.art-title{font-size:22px}
.art-accent{font-size:21px}
.art-note{margin-top:8px;font-size:13px}
.panel{padding:26px 16px 24px;overflow:visible;-webkit-mask:none;mask:none}
h1{font-size:26px}
.lead{font-size:15.5px}
.actions .btn{flex:1 1 auto}
.notes{padding-top:28px}
}
@media (max-width:380px){.facts{grid-template-columns:minmax(0,1fr)}.facts div:nth-child(2){border-top:1px solid var(--line)}.facts div:nth-child(even){border-left:0}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.acc::details-content{transition:none}}
`;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Script                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Runs in the head, before the first paint, so a remembered theme never flashes the other one. */
const THEME_BOOT = `try{var t=localStorage.getItem('nomi-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t);}catch(e){}`;

const SCRIPT = `
(() => {
  if (document.body.dataset.analytics === '1' && navigator.doNotTrack !== '1' && !navigator.globalPrivacyControl) {
    const emit = event => fetch('/analytics/event', { method:'POST', credentials:'same-origin', keepalive:true,
      headers:{'content-type':'application/json'}, body:JSON.stringify({event}) }).catch(() => {});
    let viewed = false, engaged = false;
    const view = () => { if (!viewed && document.visibilityState === 'visible') { viewed=true; void emit('view'); } };
    view(); document.addEventListener('visibilitychange',view);
    const engage = event => { if (event.isTrusted && !engaged) { engaged=true; void emit('engaged'); } };
    document.addEventListener('pointerdown',engage,{passive:true}); document.addEventListener('keydown',engage,{passive:true});
  }
  const root = document.documentElement;
  const toggle = document.getElementById('theme-toggle');
  if (toggle) {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const current = () => (root.dataset.theme === 'dark' || root.dataset.theme === 'light') ? root.dataset.theme : (media.matches ? 'dark' : 'light');
    const label = () => toggle.setAttribute('aria-label', current() === 'dark' ? 'Use the light theme' : 'Use the dark theme');
    toggle.addEventListener('click', () => {
      const next = current() === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      try { localStorage.setItem('nomi-theme', next); } catch (error) { /* the choice lasts for this page only */ }
      label();
    });
    if (media.addEventListener) media.addEventListener('change', label);
    label();
    toggle.hidden = false;
  }
  const meta = document.querySelector('meta[name="csrf-token"]');
  const token = meta ? meta.getAttribute('content') : '';
  let timer;
  const poll = async () => {
    timer = undefined;
    try {
      const res = await fetch('/setup/status.json', { credentials: 'same-origin', cache: 'no-store' });
      const body = await res.json();
      if (body.step !== document.body.dataset.step || (document.body.dataset.limited === '1' && body.limited !== true)) { location.reload(); return; }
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
    document.body.dataset.step = live.dataset.step || 'pair';
    document.body.dataset.poll = '3000';
    schedule();
  };
  const copy = document.getElementById('pair-copy');
  if (copy && navigator.clipboard && window.isSecureContext) {
    const said = copy.querySelector('.copy-label');
    let reset;
    copy.hidden = false;
    copy.addEventListener('click', async () => {
      const code = (document.getElementById('pair-code') || {}).textContent || '';
      if (!code || !said) return;
      try {
        await navigator.clipboard.writeText(code);
        said.textContent = 'Copied';
        copy.classList.add('done');
      } catch (error) {
        said.textContent = 'Select the code to copy it';
      }
      clearTimeout(reset);
      reset = setTimeout(() => { said.textContent = 'Copy'; copy.classList.remove('done'); }, 2500);
    });
  }
  for (const form of document.querySelectorAll('form[data-post]')) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const alert = form.querySelector('[role="alert"]');
      const button = form.querySelector('button[type="submit"]');
      const fields = form.querySelectorAll('input[type="password"], input[type="tel"], input[type="text"]');
      if (alert) alert.textContent = '';
      for (const field of fields) field.removeAttribute('aria-invalid');
      if (button) button.disabled = true;
      try {
        const res = await fetch(form.dataset.post, {
          method: 'POST', body: new URLSearchParams(new FormData(form)), credentials: 'same-origin', cache: 'no-store',
          referrerPolicy: 'same-origin', headers: { 'x-csrf-token': token || '' },
        });
        let body = {};
        try { body = await res.json(); } catch (error) { body = {}; }
        for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
        document.dispatchEvent(new CustomEvent('nomi-setup-result', {detail:{action:form.dataset.post,ok:res.ok && body.ok===true}}));
        if (!res.ok || body.ok !== true) {
          if (alert) alert.textContent = body.error || 'That did not work. Reload the page and try again.';
          for (const field of fields) field.setAttribute('aria-invalid', 'true');
          return;
        }
        if (body.code) { showCode(body); return; }
        location.reload();
      } catch (error) {
        document.dispatchEvent(new CustomEvent('nomi-setup-result', {detail:{action:form.dataset.post,ok:false}}));
        if (alert) alert.textContent = 'The connection dropped. Try again.';
      } finally {
        if (button) button.disabled = false;
      }
    });
  }
  let preview;
  for (const button of document.querySelectorAll('[data-voice-preview]')) {
    button.addEventListener('click', async () => {
      if (preview) preview.pause();
      const status = button.closest('.field').querySelector('[data-preview-status]');
      const voice = button.dataset.voicePreview;
      status.textContent = 'Playing ' + voice + ' preview';
      preview = new Audio(button.dataset.voiceSrc);
      const current = preview;
      current.addEventListener('ended', () => { if (preview === current) status.textContent = ''; });
      try { await current.play(); } catch (error) { status.textContent = 'Preview could not play. Try again.'; }
    });
  }
  for (const img of document.querySelectorAll('.avatar img')) {
    const drop = () => img.remove();
    if (img.complete && img.naturalWidth === 0) drop(); else img.addEventListener('error', drop);
  }
  schedule();
})();
`;

/* ------------------------------------------------------------------------------------------------------------------ */
/* Pieces                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

const svg = (size: number, body: string, cls = '') =>
  `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 20 20" width="${size}" height="${size}" aria-hidden="true">${body}</svg>`;
const stroke = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';

const ICON = {
  external: svg(16, `<path d="M7 4.5h8.5V13M15.5 4.5 5 15" ${stroke}/>`, 'i'),
  chevron: svg(18, `<path d="m5.5 8 4.5 4.5L14.5 8" ${stroke}/>`),
  alert: svg(20, `<circle cx="10" cy="10" r="8" ${stroke}/><path d="M10 6v4.6" ${stroke}/><circle cx="10" cy="13.7" r="1" fill="currentColor"/>`),
  check: svg(12, '<path d="m4.5 10.5 3.5 3.5 7.5-8" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>'),
  copy: svg(16, `<rect x="7" y="7" width="9.5" height="9.5" rx="2.2" ${stroke}/><path d="M13 7V5.2A1.7 1.7 0 0 0 11.3 3.5H5.2A1.7 1.7 0 0 0 3.5 5.2v6.1A1.7 1.7 0 0 0 5.2 13H7" ${stroke}/>`, 'i'),
  moon: svg(20, `<path d="M16.4 12.6A6.9 6.9 0 0 1 7.4 3.6a6.9 6.9 0 1 0 9 9Z" ${stroke}/>`, 'moon'),
  sun: svg(20, `<circle cx="10" cy="10" r="3.3" ${stroke}/><path d="M10 2.2v1.6M10 16.2v1.6M2.2 10h1.6M16.2 10h1.6M4.5 4.5l1.1 1.1M14.4 14.4l1.1 1.1M4.5 15.5l1.1-1.1M14.4 5.6l1.1-1.1" ${stroke}/>`, 'sun'),
};

/**
 * The glow: a speech bubble (a text) with a sound wave cut out of it (a call), blurred into light by CSS.
 * The grain: fractal noise from an SVG filter, blended over the paint. Both are inline, so nothing loads from elsewhere.
 */
const GLOW = `<svg class="glow" viewBox="0 0 400 360" aria-hidden="true">
<defs>
<radialGradient id="glow-fill" cx="42%" cy="36%" r="72%"><stop offset="0" stop-color="#fffaf0"/><stop offset=".5" stop-color="#ffe6c4"/><stop offset="1" stop-color="#ffb37f"/></radialGradient>
<mask id="glow-wave"><rect width="400" height="360" fill="#fff"/><g fill="#000">
<rect x="124" y="127" width="22" height="40" rx="11"/><rect x="163" y="99" width="22" height="96" rx="11"/><rect x="202" y="76" width="22" height="142" rx="11"/>
<rect x="241" y="106" width="22" height="82" rx="11"/><rect x="280" y="131" width="22" height="32" rx="11"/></g></mask>
</defs>
<path fill="url(#glow-fill)" mask="url(#glow-wave)" d="M122 30H286A86 86 0 0 1 372 116V178A86 86 0 0 1 286 264H172C150 296 108 322 56 330C80 302 92 276 92 254A86 86 0 0 1 36 178V116A86 86 0 0 1 122 30Z"/>
</svg>`;

const GRAIN = `<svg class="grain" aria-hidden="true"><filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="3" stitchTiles="stitch"/>
<feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#grain)"/></svg>`;

const LOGO_HEIGHT = 20;
const LOGO_WIDTH = Math.round((LOGO_SIZE.width / LOGO_SIZE.height) * LOGO_HEIGHT);

function bar(): string {
  return `<header class="bar">
<div class="brand"><img src="${esc(LOGO.src)}" alt="Chert" width="${LOGO_WIDTH}" height="${LOGO_HEIGHT}"><span class="brand-sep" aria-hidden="true"></span><span class="brand-name">Nomi</span></div>
<button type="button" class="theme" id="theme-toggle" aria-label="Use the dark theme" hidden>${ICON.moon}${ICON.sun}</button>
</header>`;
}

/** The art panel. `voice` is null where the page does not know the service (not found). */
function art(voice: boolean | null): string {
  const note = voice === null ? '' : `<p class="art-note">${voice ? 'iMessage and FaceTime Audio, through a Chert line.' : 'Over iMessage, through a Chert line.'}</p>`;
  return `<div class="art">
<div class="art-stage">
${GLOW}
<div class="caption"><p class="art-title">Your Nomi, on your phone.</p><p class="art-accent">Same companion. Same memory.</p>${note}</div>
</div>
${GRAIN}
</div>`;
}

function avatar(nomi: { id: string; name: string }, large = false): string {
  const initial = [...nomi.name.trim()][0]?.toUpperCase() ?? 'N';
  const size = large ? 76 : 48;
  return `<span class="avatar${large ? ' large' : ''}" data-initial="${esc(initial)}" aria-hidden="true"><img src="/avatar/${esc(nomi.id)}" alt="" width="${size}" height="${size}"></span>`;
}

const alertSlot = '<p class="error" role="alert"></p>';
const submit = (label: string, kind: 'primary' | 'secondary' | 'danger' = 'primary') =>
  `<button data-replay-public type="submit" class="btn ${kind}">${esc(label)}</button>`;
const external = (href: string, label: string, kind: 'primary' | 'secondary' = 'primary', id = '') =>
  `<a class="btn ${kind}"${id ? ` id="${id}"` : ''} href="${esc(href)}" target="_blank" rel="noopener noreferrer"><span data-replay-public>${esc(label)}</span>${ICON.external}<span class="sr-only"> (opens a new tab)</span></a>`;

/** A form posted by the script. With fields, the error shows under them; with a button alone, under the button. */
function form(path: string, fields: string, actions: string): string {
  const inner = fields ? `${fields}${alertSlot}<div class="actions">${actions}</div>` : `<div class="actions">${actions}</div>${alertSlot}`;
  return `<form data-post="${esc(path)}" method="post" action="${esc(path)}" novalidate>${inner}</form>`;
}

/** `id` must be unique on the page: the status page can show the same key form twice (a fix and Manage). */
function secretField(id: string, label: string, hint: string): string {
  return `<div class="field"><label for="${id}">${esc(label)}</label>
<input id="${id}" name="key" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" required aria-describedby="${id}-hint">
<p class="hint" id="${id}-hint">${esc(hint)}</p></div>`;
}

const chertKeyForm = (button: string, id = 'chert-key') => form('/setup/chert-key',
  secretField(id, 'Chert project API key', 'Stored encrypted. This page never shows it again.'), submit(button));

const nomiKeyForm = (button: string, id = 'nomi-key') => form('/setup/nomi-key',
  secretField(id, 'Nomi API key', 'Stored encrypted and used only to talk to your Nomi. This page never shows it again.'), submit(button));

const signInForm = (label: string, primary = true) => form('/setup/start', '', submit(label, primary ? 'primary' : 'secondary'));

function chertKeyHow(chertOrigin: string): string {
  return `<ol class="howto" role="list">
<li>Open <a href="${esc(chertOrigin)}" target="_blank" rel="noopener noreferrer">Chert</a> and go to the Developer page.</li>
<li>Choose Create API key. Project owners see this button.</li>
<li>Copy the key and paste it here. Chert shows it only once.</li>
</ol>`;
}

const NOMI_KEY_HOW = 'In the Nomi app, open Profile, then Integrations, and copy your API key.';

function picker(nomis: Array<{ id: string; name: string }>, button: string, view?: SetupView): string {
  const items = nomis.map((nomi, index) => `<label class="nomi"><input type="radio" name="nomiId" value="${esc(nomi.id)}"${index === 0 ? ' required' : ''}>${avatar(nomi)}<span class="name">${esc(nomi.name)}</span><span class="tick" aria-hidden="true">${ICON.check}</span></label>`).join('');
  return form('/setup/nomi', `<fieldset class="nomis"><legend class="sr-only">Your Nomis</legend>${items}</fieldset>${view?.voice ? voicePicker(view.voiceChoice) : ''}`, submit(button));
}

function voicePicker(selected: string | null): string {
  return `<div class="field"><label for="voice-choice">Call voice</label>
<select id="voice-choice" name="voiceChoice" aria-describedby="voice-hint">
<option value="automatic"${!selected ? ' selected' : ''}>Automatic</option>
${VOICE_CHOICES.map(voice => `<option value="${voice}"${selected === voice ? ' selected' : ''}>${voice[0]!.toUpperCase()}${voice.slice(1)}</option>`).join('')}
</select><p class="hint" id="voice-hint">OpenAI-generated audio, different from your Nomi’s voice in the app. Automatic keeps the current voice selection. Changes apply on your next call.</p>
<div class="actions">${VOICE_CHOICES.map(voice => `<button type="button" class="btn secondary" data-voice-preview="${voice}" data-voice-src="${esc(ASSETS.get(`/assets/voices/${voice}.mp3`)!.src)}" aria-label="Preview ${voice}">Hear ${voice[0]!.toUpperCase()}${voice.slice(1)}</button>`).join('')}</div>
<p class="hint" data-preview-status role="status"></p></div>`;
}

const chevron = `<span class="chev" aria-hidden="true">${ICON.chevron}</span>`;
function accordion(summary: string, body: string, cls = ''): string {
  return `<details class="acc${cls ? ` ${cls}` : ''}"><summary>${summary}${chevron}</summary><div class="acc-body">${body}</div></details>`;
}

const list = (items: string[]) => `<ul class="list" role="list">${items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`;

function limitsItems(view: SetupView): string[] {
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
  return items;
}

const limitsBox = (view: SetupView) =>
  `<section class="box" aria-labelledby="limits-h"><h2 id="limits-h">Before you pair: costs and limits</h2>${list(limitsItems(view))}</section>`;

function progress(view: SetupView): string {
  const simple=view.managedAuthorization||view.simpleSignup&&view.step==='signin';
  const n = simple?({signin:1,nomi_key:2,choose:3} as Partial<Record<SetupView['step'],number>>)[view.step]:STEP_NUMBER[view.step];
  if (!n) return '';
  const count=simple?3:STEPS;
  const segments = Array.from({ length: count }, (_, i) => `<span${i < n ? ' class="on"' : ''}></span>`).join('');
  return `<div class="progress"><div class="segments" aria-hidden="true">${segments}</div><p class="step">Step ${n} of ${count}</p></div>`;
}

/** The line in a sentence: a phone number stays on one line; an Apple Account email may wrap. */
function lineInText(lineNumber: string | null): string {
  if (!lineNumber) return 'your Chert line';
  return `<strong${/^[+\d\s().-]+$/.test(lineNumber) ? ' class="nowrap"' : ''}>${esc(lineNumber)}</strong>`;
}

/** The live code panel. On the status page it confirms the phone, and the page stays on the status step meanwhile. */
function pairLive(view: SetupView, onStatus = false): string {
  const to = dialable(view.lineNumber);
  return `<div id="pair-live"${onStatus ? ' data-step="status"' : ''} hidden>
<p class="lead">From the phone ending in <strong id="pair-last4">${esc(view.ownerLast4 ?? '')}</strong>, text this code to ${lineInText(view.lineNumber)}:</p>
<div class="codebox"><p class="code" id="pair-code" aria-live="polite"></p><button type="button" class="btn secondary copy" id="pair-copy" hidden>${ICON.copy}<span class="copy-label" aria-live="polite">Copy</span></button></div>
${to ? `<div class="actions"><a class="btn primary" id="pair-sms" data-to="${esc(to)}" href="sms:${esc(to)}">Open Messages</a></div>` : ''}
<p class="status" aria-live="polite">Waiting for your text. The code works for <span id="pair-minutes">15</span> minutes. This page moves on by itself.</p>
</div>`;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Steps                                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

function start(view: SetupView): string {
  const title = view.voice ? 'Text and call your Nomi' : 'Text your Nomi';
  const steps: Array<[string, string]> = view.simpleSignup?[
    ['Link your phone', 'Sign in or create a Chert account, then verify your phone once.'],
    ['Connect Nomi', 'Paste your Nomi API key and choose your companion and call voice.'],
    ['Text or call', 'Save your Nomi as a contact. No Chert API key needed.'],
  ]:[
    ['Sign in with Chert', 'Approve on Chert. A project without a line gets a free trial line.'],
    ['Add a Chert API key', 'So this connector can read and send the texts on your line.'],
    ['Connect Nomi', 'Paste the API key from the Nomi app.'],
    ['Choose your Nomi', `The one who answers your texts${view.voice ? ' and calls' : ''}.`],
    ['Pair your phone', 'Text a short code from your phone to the line.'],
  ];
  return `<h1>${title}</h1>
<p class="lead">Link the Nomi you already talk to with a Chert line. Then text it in iMessage${view.voice ? ', and call it on FaceTime Audio' : ''}.</p>
<ol class="steps" role="list">${steps.map(([name, desc]) => `<li><span class="name">${esc(name)}</span><span class="desc">${esc(desc)}</span></li>`).join('')}</ol>
<div class="spaced">${signInForm('Sign in with Chert')}</div>
<p class="hint">You can create a Chert account while you sign in. No Chert line yet? You get a free trial line during setup. Already set up? Sign in to see your Nomi’s status.</p>`;
}

function signIn(view: SetupView, now: Date): string {
  const s = view.signIn!;
  return `${progress(view)}<h1 data-replay-public>Approve on Chert</h1>
<p class="lead">Open Chert and check that it shows this code:</p>
<div class="codebox"><p class="code"><span class="sr-only">Sign-in code </span>${esc(s.userCode)}</p></div>
<div class="actions">${external(s.url, 'Open Chert')}</div>
<p class="hint">Chert asks you to sign in or create an account, and to verify your phone. Approve as an owner or admin of the project.</p>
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
  return `<section class="box" aria-labelledby="trial-h"><h2 id="trial-h">About the trial line</h2>${list(items)}</section>`;
}

function trialLine(view: SetupView): string {
  return `${progress(view)}<h1 data-replay-public>Get a free trial line</h1>
<p class="lead">This Chert project has no line your Nomi can use yet. Get a free trial line for it here.</p>
${trialFacts(view)}
${form('/setup/trial-line', '', submit('Get a trial line'))}
${accordion('Use another Chert project', `<p>To use another Chert project, sign in again and choose it.</p>${signInForm('Sign in again', false)}`, 'minor inline')}`;
}

function trialVerify(view: SetupView): string {
  const t = view.trial!;
  return `${progress(view)}<h1 data-replay-public>Verify your phone on Chert</h1>
<p class="lead">Open Chert and verify your phone there by text. Your trial line is then ready for your Nomi.</p>
<div class="actions">${external(t.verificationUrl, 'Open Chert')}</div>
<p class="status" aria-live="polite">Waiting for your phone to be verified. This page moves on by itself.</p>`;
}

function chertKey(view: SetupView, chertOrigin: string): string {
  return `${progress(view)}<h1 data-replay-public>Add a Chert API key</h1>
<p class="lead">This connector reads and sends the texts on your Chert line with a project API key.</p>
${chertKeyHow(chertOrigin)}
${chertKeyForm('Save key')}`;
}

function nomiKey(view: SetupView): string {
  return `${progress(view)}<h1 data-replay-public>Connect Nomi</h1>
<p class="lead">${NOMI_KEY_HOW}</p>
${nomiKeyForm('Connect Nomi')}`;
}

function choose(view: SetupView, nomis: Array<{ id: string; name: string }> | undefined, error: string | null | undefined): string {
  if (error || !nomis?.length) {
    return `${progress(view)}<h1 data-replay-public>Choose your Nomi</h1>
<p class="error" role="alert">${esc(error ?? 'Your Nomis could not be listed. Try again in a moment.')}</p>
<p class="lead">To use another Nomi account, paste its key. ${NOMI_KEY_HOW}</p>
${nomiKeyForm('Connect Nomi')}`;
  }
  return `${progress(view)}<h1 data-replay-public>Choose your Nomi</h1>
<p class="lead">Texts${view.voice ? ' and calls' : ''} on your Chert line go to the Nomi you choose.</p>
${picker(nomis, 'Use this Nomi', view)}`;
}

function phoneForm(view: SetupView, button: string): string {
  return form('/setup/phone', `<div class="field"><label for="phone">Your phone number</label>
<input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+1 415 555 0199" required aria-describedby="phone-hint">
<p class="hint" id="phone-hint">Include the country code. You will text ${view.voice ? 'and call ' : ''}your Nomi from this phone, and only this phone.</p></div>`, submit(button));
}

function phone(view: SetupView): string {
  return `${progress(view)}<h1 data-replay-public>Pair your phone</h1>
<div data-hide-on-code>
<p class="lead">Enter the number of the phone you will text${view.voice ? ' and call' : ''} from. Next you text a short code from it to your Chert line.</p>
${phoneForm(view, 'Get my code')}
</div>
${pairLive(view)}
${limitsBox(view)}`;
}

function pair(view: SetupView): string {
  const line = lineInText(view.lineNumber);
  const intro = view.pairing.active
    ? `<p class="lead">Your code is active. Text it from the phone ending in <strong>${esc(view.ownerLast4 ?? '')}</strong> to ${line}. Codes are shown only once; if you lost it, get a new one.</p>`
    : `<p class="lead">Get a code, then text it from the phone ending in <strong>${esc(view.ownerLast4 ?? '')}</strong> to ${line}.</p>`;
  return `${progress(view)}<h1 data-replay-public>Pair your phone</h1>
<div data-hide-on-code>
${intro}
${form('/setup/pair-code', '', submit(view.pairing.active ? 'Get a new code' : 'Get my code'))}
${accordion('Use a different phone', phoneForm(view, 'Use this phone'), 'minor inline')}
</div>
${pairLive(view)}
${limitsBox(view)}`;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Status                                                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

const attentionBox = (id: string, title: string, body: string) =>
  `<section class="attention" aria-labelledby="${id}"><div class="attention-head">${ICON.alert}<h2 id="${id}">${esc(title)}</h2></div>${body}</section>`;

/** The sentence and the fix for each reason a binding needs the person. */
function attention(view: SetupView, chertOrigin: string, nomis: PageInput['nomis'], nomisError: string | null | undefined): string {
  const reason: AttentionReason | null = view.reason;
  if (!reason) return '';
  const paused = view.state === 'needs_attention';
  const box = (title: string, body: string) => attentionBox('attention-h', title, body);
  const recheck = form('/setup/recheck', '', submit('Check again'));
  const confirmFirst = '<p>Confirm your phone below first. Then you can fix it here.</p>';
  switch (reason) {
    case 'nomi_key_invalid':
      if (view.limited) return box('Reconnect Nomi', `<p>Nomi no longer accepts the saved Nomi API key, so your Nomi cannot answer.</p>${confirmFirst}`);
      return box('Reconnect Nomi', `<p>Nomi no longer accepts the saved Nomi API key, so your Nomi cannot answer. Paste a current key.</p><p>${NOMI_KEY_HOW}</p>${nomiKeyForm('Save Nomi key', 'nomi-key-fix')}`);
    case 'nomi_missing': {
      if (view.limited) return box('Choose your Nomi again', `<p>Your chosen Nomi is no longer in your Nomi account, so texts are paused.</p>${confirmFirst}`);
      const pick = nomis?.length && !nomisError ? picker(nomis, 'Use this Nomi')
        : `<p class="error" role="alert">${esc(nomisError ?? 'Your Nomis could not be listed. Try again in a moment.')}</p>`;
      return box('Choose your Nomi again', `<p>Your chosen Nomi is no longer in your Nomi account. Choose a Nomi to turn texts back on, or paste the key of the account that has it.</p>${pick}${accordion('Paste a Nomi API key', `<p>${NOMI_KEY_HOW}</p>${nomiKeyForm('Save Nomi key', 'nomi-key-fix')}`, 'minor inline')}`);
    }
    case 'chert_login_expired': {
      const ended = view.loginExpiresAt ? ` on ${formatDate(view.loginExpiresAt)}` : '';
      const effect = paused ? 'to turn your Nomi back on' : 'to keep calls working';
      return box('Sign in with Chert again', `<p>Your Chert sign-in ended${ended}. Sign in again ${effect}.</p>${signInForm('Sign in with Chert')}`);
    }
    case 'chert_key_invalid':
      if(view.managedAuthorization)return box('Reconnect with Chert',`<p>Your Chert authorization ended. Sign in and verify your paired phone to reconnect.</p>${signInForm('Reconnect with Chert')}`);
      return box('Add a new Chert API key', `<p>Chert no longer accepts the saved project API key, so texts are paused. Create a new key and paste it here.</p>${chertKeyHow(chertOrigin)}${chertKeyForm('Save key', 'chert-key-fix')}`);
    case 'line_unavailable':
      return box('Calls are not available right now', `<p>Your Chert line is not available for calls right now.${paused ? '' : ' Texts still work.'} Check again in a few minutes.</p>${recheck}`);
    case 'line_taken':
      return box('Calls are held by another session', `<p>Another session holds calls on this Chert line, so calls do not reach your Nomi.${paused ? '' : ' Texts still work.'} Once that session ends, check again.</p>${recheck}`);
    default:
      return '';
  }
}

/** A session that signed in again proves the paired phone before it may change anything. */
function confirmBox(view: SetupView): string {
  const line = lineInText(view.lineNumber);
  const intro = view.pairing.active
    ? `<p class="hint">Your code is active. Codes are shown only once; if you lost it, get a new one.</p>`
    : '';
  return `<section class="box" aria-labelledby="confirm-h"><h2 id="confirm-h">Confirm it is you</h2>
<div data-hide-on-code>
<p>You signed in again, so this page shows your Nomi’s status. To change a key or your Nomi here, first text a short code from the phone ending in <strong>${esc(view.ownerLast4 ?? '')}</strong> to ${line}.</p>
${intro}
${form('/setup/confirm-code', '', submit(view.pairing.active ? 'Get a new code' : 'Get my code'))}
</div>
${pairLive(view, true)}
</section>`;
}

function status(input: PageInput): string {
  const { view, chertOrigin, now } = input;
  const nomi = view.nomi ?? { id: '', name: 'Your Nomi' };
  const to = dialable(view.lineNumber);
  const ready = view.state === 'ready';
  const callsOn = view.voice && view.calls === 'on';
  const chip = !ready ? ['warn', 'Needs your attention'] : view.voice && view.calls !== 'on' ? ['ok', 'Ready for texts'] : ['ok', 'Ready'];
  const actions = ready && to
    ? `<div class="actions"><a class="btn primary" href="sms:${esc(to)}">Text your Nomi</a>${callsOn ? `<a class="btn secondary" href="facetime-audio:${esc(to)}">Call your Nomi</a>` : ''}</div>`
    : '';
  const callsText = view.calls === 'on' ? 'On' : view.calls === 'held_elsewhere' ? 'Held by another session on this line' : 'Not available right now';
  let signInFact = '';
  if (view.loginExpiresAt) {
    const ended = view.loginExpiresAt.getTime() <= now.getTime();
    signInFact = `<div><dt>Chert sign-in</dt><dd>${ended ? 'Ended' : 'Until'} ${esc(formatDate(view.loginExpiresAt))}</dd></div>`;
  }
  // Calls need the Chert sign-in: an ended one is a fix to make, one ending within a week is a quiet reminder.
  let loginEnded = '';
  let loginEnding = '';
  if (view.voice && view.loginExpiresAt && view.reason !== 'chert_login_expired') {
    const left = view.loginExpiresAt.getTime() - now.getTime();
    if (left <= 0) {
      loginEnded = attentionBox('login-h', 'Sign in with Chert again',
        `<p>Your Chert sign-in ended on ${esc(formatDate(view.loginExpiresAt))}. Sign in again to keep calls working.</p>${signInForm('Sign in with Chert')}`);
    } else if (left < 7 * 24 * 60 * 60_000) {
      loginEnding = `<p class="hint">Your Chert sign-in ends on ${esc(formatDate(view.loginExpiresAt))}. Sign in again before then to keep calls working.</p>`;
    }
  }
  const expect = [
    `Texts from the phone ending in ${view.ownerLast4 ?? ''} go to ${nomi.name}’s main chat in Nomi, and the replies come back as texts.`,
    ...(view.voice ? [`Call this number on FaceTime Audio from the same phone to talk with ${nomi.name}. Texts sent during a call are answered after it ends.`] : []),
    'Photos, group chats and video are not supported. Your Nomi answers your texts; it does not start conversations.',
  ];
  return `<div class="hero">${view.nomi ? avatar(nomi, true) : ''}<div class="hero-text"><h1>${esc(nomi.name)}</h1>
<p class="chip ${chip[0]}">${chip[1]}</p></div></div>
${attention(view, chertOrigin, input.nomis, input.nomisError)}
${view.limited ? confirmBox(view) : ''}
${loginEnded}
${view.lineNumber ? `<p class="line-label">Your Nomi’s number</p><p class="number">${esc(view.lineNumber)}</p>` : ''}
${actions}
${loginEnding}
<dl class="facts">
<div><dt>Texts</dt><dd>${ready ? 'On' : 'Paused'}</dd></div>
${view.voice ? `<div><dt>Calls</dt><dd>${esc(callsText)}</dd></div>` : ''}
<div><dt>Phone</dt><dd>Ending in ${esc(view.ownerLast4 ?? '')}</dd></div>
${signInFact}
</dl>
<div class="accordion">
${accordion('<h2 id="expect-h">What to expect</h2>', list(expect))}
${accordion('<h2 id="limits-h">Costs and limits</h2>', list(limitsItems(view)))}
</div>
<section aria-labelledby="manage-h"><h2 class="manage-h" id="manage-h">Manage</h2>
<div class="accordion">
${view.limited ? '' : `${view.voice ? accordion('Call voice', form('/setup/voice', voicePicker(view.voiceChoice), submit('Save voice')), 'minor') : ''}${accordion('Replace the Nomi API key', `<p>${NOMI_KEY_HOW}</p>${nomiKeyForm('Save Nomi key', 'nomi-key-manage')}`, 'minor')}
${view.managedAuthorization?'':accordion('Replace the Chert API key', `${chertKeyHow(chertOrigin)}${chertKeyForm('Save key', 'chert-key-manage')}`, 'minor')}`}
${accordion('Sign in with Chert again', `<p>${view.managedAuthorization?'Access renews automatically while connected. Sign in again to reconnect if access ends.':'Renews this connector’s Chert sign-in for another 30 days.'}</p>${signInForm('Sign in with Chert')}`, 'minor')}
${accordion('Disconnect', `<p>Your Nomi stops answering on this line at once, waiting texts are dropped, and this connector deletes your keys and phone number.</p>
<p>Conversations already saved in Nomi stay in Nomi.</p>
${form('/disconnect', '', submit('Disconnect now', 'danger'))}`, 'minor danger')}
</div>
</section>`;
}

function disconnected(): string {
  return `<h1 data-replay-public>Disconnected</h1>
<p class="lead">Your Nomi no longer answers on the Chert line, and this connector no longer holds your keys or phone number.</p>
<p class="body">Conversations already saved in Nomi stay in Nomi.</p>
<div class="spaced">${signInForm('Set up again')}</div>`;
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

/** Quiet notes under a hairline: what the connector does and keeps, in plain words. */
function notes(view: SetupView | null): string {
  const note = (lead: string, text: string) => `<p><strong>${lead}</strong> ${text}</p>`;
  const does = note('What this does.', 'It links the Nomi you already talk to with a Chert line. Nomi keeps the personality, the chat and the memory.');
  if (!view || view.step === 'disconnected') return `<div class="notes"><div class="notes-inner">${does}</div></div>`;
  const keep = note('What we keep.', `Your keys and phone number, encrypted. Only your paired phone is served: texts${view.voice ? ' and calls' : ''} from any other phone get no answer.`);
  const first = view.step === 'status'
    ? note('Where your chats live.', 'In Nomi, as always. This connector only carries the words between your phone and your Nomi.')
    : does;
  return `<div class="notes"><div class="notes-inner">${first}${keep}</div></div>`;
}

function pollMs(view: SetupView): number {
  if (view.step === 'signin' && view.signIn) return Math.max(2000, view.signIn.intervalMs);
  if (view.step === 'trial_verify') return 3000;
  if (view.step === 'pair' && view.pairing.active) return 3000;
  if (view.step === 'status' && view.limited && view.pairing.active) return 3000;
  return 0;
}

interface Layout {
  replay?: ReplayConfig;
  title: string;
  publicOrigin?: string;
  nonce: string;
  csrf: string;
  attrs: string;
  content: string;
  voice: boolean | null;
  notes: string;
}

function socialMetadata(publicOrigin: string, voice: boolean | null): string {
  const url = esc(new URL('/', publicOrigin).href);
  const image = esc(new URL(PREVIEW_IMAGE.src, publicOrigin).href);
  const title = voice ? 'Text and call your Nomi' : 'Text your Nomi';
  const description = `Your Nomi, on your phone. Same companion. Same memory. ${voice ? 'iMessage and FaceTime Audio' : 'Over iMessage'}, through a Chert line.`;
  const alt = 'A glowing speech bubble on a blue, purple and peach background';
  return `<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Nomi on Chert">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${image}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="${PREVIEW_IMAGE_SIZE.width}">
<meta property="og:image:height" content="${PREVIEW_IMAGE_SIZE.height}">
<meta property="og:image:alt" content="${alt}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">
<meta name="twitter:image" content="${image}">
<meta name="twitter:image:alt" content="${alt}">`;
}

function layout(page: Layout): string {
  const nonce = esc(page.nonce);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="csrf-token" content="${esc(page.csrf)}">
<title>${esc(page.title)}</title>
<link rel="icon" type="image/png" href="${esc(PREVIEW_IMAGE.src)}">
${page.publicOrigin ? socialMetadata(page.publicOrigin, page.voice) : ''}
<script nonce="${nonce}">${THEME_BOOT}</script>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body${page.attrs}>
<div class="frame">
${bar()}
${art(page.voice)}
<main class="panel">
<div class="content">
<noscript><p class="notice">This page needs JavaScript to save each step.</p></noscript>
${page.content}
</div>
${page.notes}
</main>
</div>
<script nonce="${nonce}">${SCRIPT}</script>
${page.replay && page.publicOrigin ? `<script nonce="${nonce}">${replayScript(page.replay,page.publicOrigin,page.nonce)}</script>` : ''}
</body>
</html>`;
}

export function renderPage(input: PageInput): string {
  const { view } = input;
  const notice = view.notice ? `<div class="notice" role="status">${ICON.alert}<p>${esc(view.notice)}</p></div>` : '';
  const title = view.step === 'status' && view.nomi ? `${view.nomi.name} on Chert` : 'Link your Nomi';
  return layout({
    title, replay: input.replay, publicOrigin: input.publicOrigin, nonce: input.nonce, csrf: input.csrf,
    attrs: ` data-analytics="${input.analytics ? '1' : '0'}" data-step="${esc(view.step)}" data-poll="${pollMs(view)}"${view.limited ? ' data-limited="1"' : ''}`,
    content: `${notice}${body(input)}${input.analytics ? `<p class="hint">${input.replay ? 'We use PostHog to record setup clicks and page interactions. Inputs and personal details are masked.' : 'We use anonymous browser and setup counts to improve this connector. No keys or conversations are tracked.'} <a href="/?analytics=off">Turn off usage analytics${input.replay ? ' and recordings' : ''}</a></p>` : ''}`, voice: view.voice, notes: notes(view),
  });
}

export function renderNotFound(nonce: string): string {
  return layout({
    title: 'Not found', nonce, csrf: '', attrs: ' data-step="none" data-poll="0"', voice: null, notes: notes(null),
    content: '<h1>Not found</h1><p class="lead">This page does not exist.</p><div class="actions"><a class="btn primary" href="/">Go to the start</a></div>',
  });
}

/** A page that failed on our side. Nothing about the failure is shown; the log has its code. */
export function renderServerError(nonce: string): string {
  return layout({
    title: 'Something went wrong', nonce, csrf: '', attrs: ' data-step="none" data-poll="0"', voice: null, notes: notes(null),
    content: '<h1>Something went wrong</h1><p class="lead">This page could not load. Try again in a moment.</p><div class="actions"><a class="btn primary" href="/">Go to the start</a></div>',
  });
}
