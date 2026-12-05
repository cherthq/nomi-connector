/**
 * Structured logs, one JSON object per line. Logs carry identifiers, states, timings and reason codes only: never a
 * credential, a message or reply body, a transcript, or a phone number. Field names that could hold one are dropped,
 * and any value that looks like a credential is masked, as a second line of defence.
 */
export type Fields = Record<string, unknown>;

const DROPPED_FIELD = /token|secret|password|authorization|cookie|api_?key|credential|text|body|transcript|phone|recipient|from|reply|message_text/i;
/** Chert credentials, JSON Web Tokens, provider keys, and any UUID (a Nomi API key is a UUID). */
const CREDENTIAL_VALUE = /(f[tn][a-z]_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
/** Identifiers that are UUIDs and safe to log. */
const ALLOWED_FIELDS = new Set(['binding_id', 'call_id', 'project_id', 'line_id', 'message_id', 'connector_binding_id', 'request_id', 'nomi_id', 'session_id', 'onboarding_id']);

export function redact(fields: Fields): Fields {
  const out: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(key) && DROPPED_FIELD.test(key)) continue;
    if (typeof value === 'string') out[key] = ALLOWED_FIELDS.has(key) ? value : value.replace(CREDENTIAL_VALUE, '[redacted]');
    else if (value instanceof Error) out[key] = value.name;
    else out[key] = value;
  }
  return out;
}

export interface Logger {
  info(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  error(event: string, fields?: Fields): void;
}

export function createLogger(write: (line: string) => void = line => process.stdout.write(`${line}\n`)): Logger {
  const emit = (level: string, event: string, fields: Fields = {}) =>
    write(JSON.stringify({ at: new Date().toISOString(), level, event, ...redact(fields) }));
  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
