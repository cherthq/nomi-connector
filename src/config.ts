import { z } from 'zod';

/** Every setting the connector reads, from the environment only. Secrets are never logged or returned. */
export interface Config {
  port: number;
  replay?: { token: string; host: string };
  /** The connector's own public address, used in setup links. No trailing slash. */
  publicOrigin: string;
  /** Postgres connection string. Without it the connector keeps state in memory, which is only for tests and local runs. */
  databaseUrl: string | undefined;
  /** Seal keys by version. The highest version seals; every listed version opens. */
  sealKeys: Map<number, Buffer>;
  /** Signs setup cookies, form tokens and pairing digests when set; otherwise the lowest seal key version does. */
  sessionKey?: Buffer;
  chertOrigin: string;
  simpleSignup?: boolean;
  nomiClientSecret?: string;
  relayOrigin: string;
  nomiOrigin: string;
  /** FaceTime Audio needs a LiveKit project and a speech provider. Without them the connector serves iMessage only. */
  livekit: { url: string; apiKey: string; apiSecret: string } | undefined;
  openaiApiKey: string | undefined;
  voice: { sttModel: string; ttsModel: string; ttsVoice: string; thinkingCueMs: number; sttStreaming: boolean };
  pollIntervalMs: number;
  /** Bearer token for the read-only operator status route. Absent: the route is off. */
  operatorToken: string | undefined;
}

const origin = z.string().url().transform(value => value.replace(/\/+$/, ''));

function sealKeysFrom(env: NodeJS.ProcessEnv): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  const current = env.CONNECTOR_SEAL_KEY;
  const version = Number(env.CONNECTOR_SEAL_KEY_VERSION ?? '1');
  if (!Number.isInteger(version) || version < 1 || version > 9999) throw new Error('CONNECTOR_SEAL_KEY_VERSION must be a positive integer');
  if (current) keys.set(version, decodeKey(current, 'CONNECTOR_SEAL_KEY'));
  for (const [name, value] of Object.entries(env)) {
    const match = /^CONNECTOR_SEAL_KEY_V(\d{1,4})$/.exec(name);
    if (match && value) {
      const v = Number(match[1]);
      if (v !== version) keys.set(v, decodeKey(value, name));
    }
  }
  return keys;
}

function decodeKey(value: string, name: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error(`${name} must be 32 bytes in base64`);
  return key;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const sealKeys = sealKeysFrom(env);
  if (sealKeys.size === 0) throw new Error('CONNECTOR_SEAL_KEY is required');
  const port = Number(env.PORT ?? '8080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a TCP port');
  const publicOrigin = origin.parse(env.PUBLIC_ORIGIN ?? `http://localhost:${port}`);
  const livekit = env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET
    ? { url: env.LIVEKIT_URL, apiKey: env.LIVEKIT_API_KEY, apiSecret: env.LIVEKIT_API_SECRET }
    : undefined;
  if (livekit && !/^wss:\/\/[^/?#@]+\/?$/.test(livekit.url)) throw new Error('LIVEKIT_URL must be wss://HOST');
  const pollIntervalMs = Number(env.POLL_INTERVAL_MS ?? '2000');
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 500 || pollIntervalMs > 60_000) throw new Error('POLL_INTERVAL_MS must be 500 to 60000');
  const thinkingCueMs = Number(env.VOICE_THINKING_CUE_MS ?? '3000');
  if (!Number.isInteger(thinkingCueMs) || thinkingCueMs < 0) throw new Error('VOICE_THINKING_CUE_MS must be 0 (off) or more');
  const operatorToken = env.OPERATOR_TOKEN;
  if (operatorToken !== undefined && operatorToken.length < 32) throw new Error('OPERATOR_TOKEN must be at least 32 characters');
  const sessionKey = env.CONNECTOR_SESSION_KEY ? decodeKey(env.CONNECTOR_SESSION_KEY, 'CONNECTOR_SESSION_KEY') : undefined;
  if(env.CHERT_SIMPLE_SIGNUP==='1'&&(!env.CHERT_NOMI_CLIENT_SECRET||env.CHERT_NOMI_CLIENT_SECRET.length<32))throw new Error('CHERT_NOMI_CLIENT_SECRET is required for simple signup');
  let replay: Config['replay'];
  if (env.POSTHOG_PROJECT_TOKEN || env.POSTHOG_HOST) {
    if (!env.POSTHOG_PROJECT_TOKEN || !/^phc_[A-Za-z0-9]+$/.test(env.POSTHOG_PROJECT_TOKEN)) throw new Error('POSTHOG_PROJECT_TOKEN must be a public project token');
    const host = env.POSTHOG_HOST;
    if (!host || !['https://us.i.posthog.com','https://eu.i.posthog.com'].includes(host)) throw new Error('POSTHOG_HOST must be a supported HTTPS ingestion origin');
    replay = { token: env.POSTHOG_PROJECT_TOKEN, host };
  }
  return {
    simpleSignup: env.CHERT_SIMPLE_SIGNUP==='1',
    nomiClientSecret: env.CHERT_NOMI_CLIENT_SECRET,
    replay,
    port,
    publicOrigin,
    databaseUrl: env.DATABASE_URL || undefined,
    sealKeys,
    sessionKey,
    chertOrigin: origin.parse(env.CHERT_ORIGIN ?? 'https://app.trychert.com'),
    relayOrigin: origin.parse(env.CHERT_RELAY_ORIGIN ?? 'https://connector-relay-production.up.railway.app'),
    nomiOrigin: origin.parse(env.NOMI_ORIGIN ?? 'https://api.nomi.ai'),
    livekit,
    openaiApiKey: env.OPENAI_API_KEY || undefined,
    voice: {
      sttModel: env.VOICE_STT_MODEL ?? 'gpt-4o-mini-transcribe',
      ttsModel: env.VOICE_TTS_MODEL ?? 'gpt-4o-mini-tts',
      ttsVoice: env.VOICE_TTS_VOICE ?? 'coral',
      thinkingCueMs,
      sttStreaming: env.VOICE_STT_STREAMING === '1',
    },
    pollIntervalMs,
    operatorToken,
  };
}

/** FaceTime Audio is offered only when both LiveKit and the speech provider are configured. */
export function voiceAvailable(config: Config): boolean {
  return Boolean(config.livekit && config.openaiApiKey);
}
