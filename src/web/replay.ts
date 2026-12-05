import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export interface ReplayConfig { token: string; host: string }
const require = createRequire(import.meta.url);
// Pin the recorder with the app. No remote scripts or project-wide settings changes are needed.
export const REPLAY_SDK = readFileSync(require.resolve('posthog-js/dist/array.full.no-external.js'));
export const REPLAY_PATH = '/assets/replay-sdk.js';
export const REPLAY_SRC = `${REPLAY_PATH}?v=${createHash('sha256').update(REPLAY_SDK).digest('hex').slice(0,12)}`;
const json = (value: unknown) => JSON.stringify(value).replace(/</g,'\\u003c');

/** Only fixed step/action names leave the page. Account identity never goes to PostHog. */
export function replayScript(config: ReplayConfig, origin: string, nonce: string): string {
  return `(() => {
    if (navigator.doNotTrack === '1' || navigator.globalPrivacyControl) return;
    const config = ${json(config)}, origin = ${json(origin)};
    const steps = new Set(['start','signin','trial_line','trial_verify','chert_key','nomi_key','choose','phone','pair','status','disconnected']);
    const actions = new Set(['/setup/start','/setup/trial-line','/setup/chert-key','/setup/nomi-key','/setup/nomi','/setup/phone','/setup/pair-code','/setup/voice','/setup/confirm-code','/setup/recheck','/disconnect']);
    const step = () => steps.has(document.body.dataset.step) ? document.body.dataset.step : 'unknown';
    const script = document.createElement('script');
    script.src = ${json(REPLAY_SRC)}; script.nonce = ${json(nonce)}; script.async = true;
    script.onload = () => {
      try {
        const ph = window.posthog;
        ph.init(config.token, {
          api_host: config.host, defaults: '2026-08-30',
          person_profiles: 'never', persistence: 'sessionStorage', cross_subdomain_cookie: false,
          respect_dnt: true, ip: false, save_referrer: false, store_google: false,
          autocapture: false, capture_pageview: false, capture_pageleave: false,
          capture_exceptions: false, capture_performance: false, capture_heatmaps: false,
          capture_dead_clicks: false, rageclick: false, disable_surveys: true,
          enable_recording_console_log: false, disable_external_dependency_loading: true,
          session_recording: {
            maskAllInputs: true, maskInputFn: () => '[hidden]',
            maskTextSelector: '*',
            maskTextFn: (text, element) => element?.closest('[data-replay-public]') ? text : text.replace(/\\S/g,'*'),
            // Preserve layout and static control identifiers; redact URLs, values, nonces and data attributes.
            maskAttributeFn: (name, value) => ['class','id','type','for','role','width','height','hidden','aria-hidden','viewBox','d','fill','xmlns'].includes(name) ? value : '',
            blockSelector: 'meta,script,title,img,iframe,canvas,video,audio,.avatar,.nomis,[data-replay-private]',
            slimDOMOptions: 'all', recordHeaders: false, recordBody: false,
            captureCanvas: {recordCanvas: false}, captureJsonLd: false,
            maskCapturedNetworkRequestFn: request => ({...request, name: origin + '/'}),
          },
          before_send: event => {
            if (!event) return null;
            if (!['$pageview','$pageleave','$snapshot','nomi_setup_step','nomi_setup_click','nomi_setup_submit','nomi_setup_result'].includes(event.event)) return null;
            const allowed = new Set(['token','distinct_id','$device_id','$session_id','$window_id','$snapshot_data','$snapshot_bytes','$lib','$lib_version','$time','$sent_at','$browser','$browser_version','$os','$os_version','$device_type','$screen_height','$screen_width','$viewport_height','$viewport_width','$session_recording_start_reason','$session_recording_start_time','$session_recording_maximum_duration','$session_recording_minimum_duration','$session_recording_sample_rate','$session_recording_url_trigger','$session_recording_event_trigger','$session_recording_trigger_type','$session_recording_canvas_recording','$session_recording_network_payload_capture','$session_recording_console_log_capture','$session_recording_masking','$session_recording_full_snapshot_interval','$session_recording_script_config','step','action','target','ok']);
            for (const key of Object.keys(event.properties)) if (!allowed.has(key)) delete event.properties[key];
            Object.assign(event.properties, {app:'nomi-connector', $current_url:origin+'/', $host:new URL(origin).host, $pathname:'/', $process_person_profile:false, $ip:null});
            return event;
          },
          loaded: client => {
            client.capture('$pageview');
            client.capture('nomi_setup_step',{step:step()});
          },
        });
        document.addEventListener('click', event => {
          if (!event.isTrusted || !(event.target instanceof Element)) return;
          const target=event.target.closest('button,a,summary,input,select');
          if (!target) return;
          const action=target.closest('form')?.dataset.post;
          ph.capture('nomi_setup_click',{step:step(),target:target.tagName.toLowerCase(),...(actions.has(action)?{action}: {})});
        },true);
        document.addEventListener('submit', event => {
          const action=event.target?.dataset?.post;
          if (event.isTrusted && actions.has(action)) ph.capture('nomi_setup_submit',{step:step(),action});
        },true);
        document.addEventListener('nomi-setup-result', event => {
          const action=event.detail?.action;
          if (actions.has(action)) ph.capture('nomi_setup_result',{step:step(),action,ok:event.detail.ok===true});
        });
      } catch { /* Optional telemetry must never interrupt setup. */ }
    };
    document.head.append(script);
  })();`;
}
