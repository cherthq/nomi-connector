import type { AnalyticsInput, AnalyticsRow } from '../analytics.js';
import pg from 'pg';
import type {
  Binding, BindingPatch, BindingState, CallPatch, CallRecord, InboundMessage, InboundPatch, InboundState, InboundTally, SecretName, SetupSession,
  SetupSessionPatch, Store,
} from './types.js';

/**
 * Durable state in Postgres. Migrations are additive and run at start under an advisory lock, so two processes starting
 * together do not race. Message rows keep bodies only while they are needed; a finished message keeps its states only.
 */
const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      create table if not exists bindings (
        id uuid primary key,
        state text not null check (state in ('setup','ready','needs_attention','disconnected')),
        reason text,
        chert_project_id uuid,
        chert_line_id uuid,
        line_number text,
        owner_last4 text check (owner_last4 is null or owner_last4 ~ '^[0-9]{4}$'),
        nomi_id text,
        nomi_name text,
        chert_login_expires_at timestamptz,
        connector_binding_id text,
        connector_scope jsonb,
        messages_since timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      );
      create index if not exists bindings_state on bindings (state);
      create index if not exists bindings_project on bindings (chert_project_id);
      create table if not exists binding_secrets (
        binding_id uuid not null references bindings(id),
        name text not null,
        sealed text not null,
        updated_at timestamptz not null default now(),
        primary key (binding_id, name)
      );
      create table if not exists inbound_messages (
        binding_id uuid not null references bindings(id),
        chert_message_id text not null,
        chert_created_at timestamptz not null,
        state text not null check (state in ('queued','nomi_pending','nomi_uncertain','reply_pending','replied','reply_unknown','failed','expired','skipped')),
        text_sealed text,
        reply_sealed text,
        reply_chert_id text,
        reply_chert_state text,
        outcome text,
        attempts integer not null default 0,
        not_before timestamptz,
        received_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        primary key (binding_id, chert_message_id)
      );
      create index if not exists inbound_by_state on inbound_messages (binding_id, state, chert_created_at);
      create table if not exists calls (
        binding_id uuid not null references bindings(id),
        call_id text not null,
        state text not null check (state in ('offered','declined','accepted','active','ended','failed')),
        reason text,
        room text,
        offered_at timestamptz not null,
        decided_at timestamptz,
        bridge_ready_at timestamptz,
        ended_at timestamptz,
        metrics jsonb not null default '{}'::jsonb,
        primary key (binding_id, call_id)
      );
      create table if not exists setup_sessions (
        id uuid primary key,
        binding_id uuid not null references bindings(id),
        device_code_sealed text,
        pairing_digest text,
        pairing_expires_at timestamptz,
        expires_at timestamptz not null,
        created_at timestamptz not null default now()
      );
      create index if not exists setup_sessions_pairing on setup_sessions (pairing_digest);
    `,
  },
  {
    version: 2,
    sql: 'alter table setup_sessions add column if not exists onboarding_sealed text',
  },
  {
    version: 3,
    // When the connector last texted a binding's owner a notice of each kind, so the same trouble is told once a while.
    sql: `
      create table if not exists binding_notices (
        binding_id uuid not null references bindings(id),
        kind text not null,
        sent_at timestamptz not null,
        primary key (binding_id, kind)
      );
    `,
  },
  {
    version: 4,
    // Delivery states in Chert's message list are matched to the journal by the reply's Chert id.
    sql: 'create index if not exists inbound_by_reply on inbound_messages (binding_id, reply_chert_id) where reply_chert_id is not null',
  },
  {
    version: 5,
    // When a setup session proved the paired phone. A session that signed in again to a paired binding starts without.
    sql: 'alter table setup_sessions add column if not exists phone_verified_at timestamptz',
  },
  { version: 6, sql: 'alter table bindings add column if not exists voice_choice text' },
  { version: 7, sql: `
    create table analytics_daily (
      visitor_id uuid not null, day date not null, event text not null,
      first_at timestamptz not null, last_at timestamptz not null, count integer not null default 1,
      primary key (visitor_id, day, event)
    );
    create index analytics_daily_day on analytics_daily(day);
  ` },
];

const BINDING_COLUMNS: Record<keyof BindingPatch, string> = {
  state: 'state', reason: 'reason', chertProjectId: 'chert_project_id', chertLineId: 'chert_line_id', lineNumber: 'line_number',
  ownerLast4: 'owner_last4', nomiId: 'nomi_id', nomiName: 'nomi_name', voiceChoice: 'voice_choice', chertLoginExpiresAt: 'chert_login_expires_at',
  connectorBindingId: 'connector_binding_id', connectorScope: 'connector_scope', messagesSince: 'messages_since',
};
const INBOUND_COLUMNS: Record<keyof InboundPatch, string> = {
  state: 'state', textSealed: 'text_sealed', replySealed: 'reply_sealed', replyChertId: 'reply_chert_id',
  replyChertState: 'reply_chert_state', outcome: 'outcome', attempts: 'attempts', notBefore: 'not_before',
};
const CALL_COLUMNS: Record<keyof CallPatch, string> = {
  state: 'state', reason: 'reason', room: 'room', decidedAt: 'decided_at', bridgeReadyAt: 'bridge_ready_at', endedAt: 'ended_at', metrics: 'metrics',
};

type Row = Record<string, unknown>;
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string));

function toBinding(row: Row): Binding {
  return {
    id: row.id as string, state: row.state as BindingState, reason: (row.reason as Binding['reason']) ?? null,
    chertProjectId: (row.chert_project_id as string) ?? null, chertLineId: (row.chert_line_id as string) ?? null,
    lineNumber: (row.line_number as string) ?? null, ownerLast4: (row.owner_last4 as string) ?? null,
    nomiId: (row.nomi_id as string) ?? null, nomiName: (row.nomi_name as string) ?? null, voiceChoice: (row.voice_choice as string) ?? null,
    chertLoginExpiresAt: date(row.chert_login_expires_at), connectorBindingId: (row.connector_binding_id as string) ?? null,
    connectorScope: (row.connector_scope as Record<string, unknown>) ?? null, messagesSince: date(row.messages_since),
    createdAt: new Date(row.created_at as string), updatedAt: new Date(row.updated_at as string),
  };
}

function toInbound(row: Row): InboundMessage {
  return {
    bindingId: row.binding_id as string, chertMessageId: row.chert_message_id as string, chertCreatedAt: new Date(row.chert_created_at as string),
    state: row.state as InboundState, textSealed: (row.text_sealed as string) ?? null, replySealed: (row.reply_sealed as string) ?? null,
    replyChertId: (row.reply_chert_id as string) ?? null, replyChertState: (row.reply_chert_state as string) ?? null,
    outcome: (row.outcome as string) ?? null, attempts: Number(row.attempts), notBefore: date(row.not_before),
    receivedAt: new Date(row.received_at as string), updatedAt: new Date(row.updated_at as string),
  };
}

function toCall(row: Row): CallRecord {
  return {
    bindingId: row.binding_id as string, callId: row.call_id as string, state: row.state as CallRecord['state'],
    reason: (row.reason as string) ?? null, room: (row.room as string) ?? null, offeredAt: new Date(row.offered_at as string),
    decidedAt: date(row.decided_at), bridgeReadyAt: date(row.bridge_ready_at), endedAt: date(row.ended_at),
    metrics: (row.metrics as Record<string, number>) ?? {},
  };
}

function toSession(row: Row): SetupSession {
  return {
    id: row.id as string, bindingId: row.binding_id as string, deviceCodeSealed: (row.device_code_sealed as string) ?? null,
    pairingDigest: (row.pairing_digest as string) ?? null, pairingExpiresAt: date(row.pairing_expires_at),
    onboardingSealed: (row.onboarding_sealed as string) ?? null, phoneVerifiedAt: date(row.phone_verified_at),
    expiresAt: new Date(row.expires_at as string), createdAt: new Date(row.created_at as string),
  };
}

/** Builds `col = $n` assignments from a patch; values are always parameters, column names come from fixed maps. */
function assignments<P extends object>(patch: P, columns: Record<keyof P, string>, start: number): { sql: string[]; values: unknown[] } {
  const sql: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = columns[key as keyof P];
    if (!column || value === undefined) continue;
    values.push(column === 'connector_scope' || column === 'metrics' ? (value === null ? null : JSON.stringify(value)) : value);
    sql.push(`${column} = $${start + values.length - 1}`);
  }
  return { sql, values };
}

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  /**
   * TLS follows the connection string (`sslmode=verify-full` and friends), with the certificate checked; a private
   * network address needs none. `onError` hears failures of idle pooled connections (a database restart or a proxy
   * cutting idle links): without a listener node-postgres raises them as uncaught exceptions and the process stops.
   */
  constructor(connectionString: string, options: { onError?: (error: Error) => void } = {}) {
    this.pool = new pg.Pool({ connectionString, max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
    this.pool.on('error', error => options.onError?.(error));
  }

  async recordAnalytics(input: AnalyticsInput): Promise<void> {
    await this.pool.query(`insert into analytics_daily (visitor_id,day,event,first_at,last_at) values ($1,$2,$3,$4,$4)
      on conflict (visitor_id,day,event) do update set last_at=excluded.last_at,count=analytics_daily.count+1`,
      [input.visitorId,input.at.toISOString().slice(0,10),input.event,input.at]);
  }
  async listAnalytics(since: Date, limit: number): Promise<AnalyticsRow[]> {
    const { rows } = await this.pool.query('select visitor_id,event,day::text,first_at,last_at,count from analytics_daily where day >= $1 order by first_at limit $2', [since.toISOString().slice(0,10),limit]);
    return rows.map(r => ({ visitorId:r.visitor_id,event:r.event,day:r.day,firstAt:new Date(r.first_at),lastAt:new Date(r.last_at),count:Number(r.count) }));
  }
  async pruneAnalytics(before: Date): Promise<void> {
    await this.pool.query('delete from analytics_daily where day < $1', [before.toISOString().slice(0,10)]);
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select pg_advisory_xact_lock(hashtext('nomi-connector-migrations'))`);
      await client.query('create table if not exists connector_migrations (version integer primary key, applied_at timestamptz not null default now())');
      const applied = new Set((await client.query('select version from connector_migrations')).rows.map(r => Number(r.version)));
      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        await client.query(migration.sql);
        await client.query('insert into connector_migrations (version) values ($1)', [migration.version]);
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async createBinding(): Promise<Binding> {
    const { rows } = await this.pool.query(`insert into bindings (id, state) values (gen_random_uuid(), 'setup') returning *`);
    return toBinding(rows[0]!);
  }

  async getBinding(id: string): Promise<Binding | undefined> {
    const { rows } = await this.pool.query('select * from bindings where id = $1', [id]);
    return rows[0] ? toBinding(rows[0]) : undefined;
  }

  async updateBinding(id: string, patch: BindingPatch): Promise<Binding> {
    const { sql, values } = assignments(patch, BINDING_COLUMNS, 2);
    const { rows } = await this.pool.query(
      `update bindings set ${[...sql, 'updated_at = now()'].join(', ')} where id = $1 returning *`, [id, ...values]);
    if (!rows[0]) throw new Error('binding not found');
    return toBinding(rows[0]);
  }

  async listBindings(states: BindingState[]): Promise<Binding[]> {
    const { rows } = await this.pool.query('select * from bindings where state = any($1::text[]) order by created_at', [states]);
    return rows.map(toBinding);
  }

  async getSecret(bindingId: string, name: SecretName): Promise<string | undefined> {
    const { rows } = await this.pool.query('select sealed from binding_secrets where binding_id = $1 and name = $2', [bindingId, name]);
    return rows[0]?.sealed as string | undefined;
  }

  async setSecret(bindingId: string, name: SecretName, sealed: string | null): Promise<void> {
    if (sealed === null) {
      await this.pool.query('delete from binding_secrets where binding_id = $1 and name = $2', [bindingId, name]);
      return;
    }
    await this.pool.query(
      `insert into binding_secrets (binding_id, name, sealed) values ($1, $2, $3)
       on conflict (binding_id, name) do update set sealed = excluded.sealed, updated_at = now()`, [bindingId, name, sealed]);
  }

  async replaceSecret(bindingId: string, name: SecretName, expected: string, sealed: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'update binding_secrets set sealed = $4, updated_at = now() where binding_id = $1 and name = $2 and sealed = $3',
      [bindingId, name, expected, sealed]);
    return rowCount === 1;
  }

  async clearSecrets(bindingId: string): Promise<void> {
    await this.pool.query('delete from binding_secrets where binding_id = $1', [bindingId]);
  }

  async insertInbound(message: Omit<InboundMessage, 'receivedAt' | 'updatedAt'>): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `insert into inbound_messages (binding_id, chert_message_id, chert_created_at, state, text_sealed, reply_sealed, reply_chert_id,
         reply_chert_state, outcome, attempts, not_before)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing`,
      [message.bindingId, message.chertMessageId, message.chertCreatedAt, message.state, message.textSealed, message.replySealed,
        message.replyChertId, message.replyChertState, message.outcome, message.attempts, message.notBefore]);
    return rowCount === 1;
  }

  async getInbound(bindingId: string, chertMessageId: string): Promise<InboundMessage | undefined> {
    const { rows } = await this.pool.query('select * from inbound_messages where binding_id = $1 and chert_message_id = $2', [bindingId, chertMessageId]);
    return rows[0] ? toInbound(rows[0]) : undefined;
  }

  async transitionInbound(bindingId: string, chertMessageId: string, from: InboundState[], patch: InboundPatch): Promise<InboundMessage | undefined> {
    const { sql, values } = assignments(patch, INBOUND_COLUMNS, 4);
    const { rows } = await this.pool.query(
      `update inbound_messages set ${[...sql, 'updated_at = now()'].join(', ')}
       where binding_id = $1 and chert_message_id = $2 and state = any($3::text[]) returning *`,
      [bindingId, chertMessageId, from, ...values]);
    return rows[0] ? toInbound(rows[0]) : undefined;
  }

  async listInbound(bindingId: string, states: InboundState[], limit: number): Promise<InboundMessage[]> {
    const { rows } = await this.pool.query(
      `select * from inbound_messages where binding_id = $1 and state = any($2::text[])
       order by chert_created_at, chert_message_id limit $3`, [bindingId, states, limit]);
    return rows.map(toInbound);
  }

  async listInboundInState(state: InboundState): Promise<InboundMessage[]> {
    const { rows } = await this.pool.query('select * from inbound_messages where state = $1 order by chert_created_at', [state]);
    return rows.map(toInbound);
  }

  async findInboundByReply(bindingId: string, replyChertId: string): Promise<InboundMessage | undefined> {
    const { rows } = await this.pool.query(
      'select * from inbound_messages where binding_id = $1 and reply_chert_id = $2 limit 1', [bindingId, replyChertId]);
    return rows[0] ? toInbound(rows[0]) : undefined;
  }

  async claimNotice(bindingId: string, kind: string, at: Date, quietSince: Date): Promise<boolean> {
    // One statement, so two claims at once cannot both win: the update applies only when the last notice is old enough.
    const { rowCount } = await this.pool.query(
      `insert into binding_notices as n (binding_id, kind, sent_at) values ($1, $2, $3)
       on conflict (binding_id, kind) do update set sent_at = excluded.sent_at where n.sent_at <= $4`,
      [bindingId, kind, at, quietSince]);
    return rowCount === 1;
  }

  async releaseNotice(bindingId: string, kind: string, at: Date): Promise<void> {
    await this.pool.query('delete from binding_notices where binding_id = $1 and kind = $2 and sent_at = $3', [bindingId, kind, at]);
  }

  async upsertCall(record: CallRecord): Promise<void> {
    await this.pool.query(
      `insert into calls (binding_id, call_id, state, reason, room, offered_at, decided_at, bridge_ready_at, ended_at, metrics)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (binding_id, call_id) do update set state = excluded.state, reason = excluded.reason, room = excluded.room,
         decided_at = excluded.decided_at, bridge_ready_at = excluded.bridge_ready_at, ended_at = excluded.ended_at, metrics = excluded.metrics`,
      [record.bindingId, record.callId, record.state, record.reason, record.room, record.offeredAt, record.decidedAt,
        record.bridgeReadyAt, record.endedAt, JSON.stringify(record.metrics)]);
  }

  async getCall(bindingId: string, callId: string): Promise<CallRecord | undefined> {
    const { rows } = await this.pool.query('select * from calls where binding_id = $1 and call_id = $2', [bindingId, callId]);
    return rows[0] ? toCall(rows[0]) : undefined;
  }

  async updateCall(bindingId: string, callId: string, patch: CallPatch): Promise<CallRecord | undefined> {
    const { metrics, ...rest } = patch;
    const { sql, values } = assignments(rest, CALL_COLUMNS, 3);
    if (metrics) {
      values.push(JSON.stringify(metrics));
      sql.push(`metrics = metrics || $${3 + values.length - 1}::jsonb`);
    }
    if (sql.length === 0) return this.getCall(bindingId, callId);
    const { rows } = await this.pool.query(
      `update calls set ${sql.join(', ')} where binding_id = $1 and call_id = $2 returning *`, [bindingId, callId, ...values]);
    return rows[0] ? toCall(rows[0]) : undefined;
  }

  async listOpenCalls(): Promise<CallRecord[]> {
    const { rows } = await this.pool.query(`select * from calls where state not in ('ended','failed','declined')`);
    return rows.map(toCall);
  }

  async createSetupSession(bindingId: string, expiresAt: Date): Promise<SetupSession> {
    const { rows } = await this.pool.query(
      'insert into setup_sessions (id, binding_id, expires_at) values (gen_random_uuid(), $1, $2) returning *', [bindingId, expiresAt]);
    return toSession(rows[0]!);
  }

  async getSetupSession(id: string): Promise<SetupSession | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    const { rows } = await this.pool.query('select * from setup_sessions where id = $1', [id]);
    return rows[0] ? toSession(rows[0]) : undefined;
  }

  async updateSetupSession(id: string, patch: SetupSessionPatch): Promise<SetupSession> {
    const columns: Record<keyof SetupSessionPatch, string> = {
      deviceCodeSealed: 'device_code_sealed', pairingDigest: 'pairing_digest', pairingExpiresAt: 'pairing_expires_at',
      onboardingSealed: 'onboarding_sealed', phoneVerifiedAt: 'phone_verified_at', expiresAt: 'expires_at',
    };
    const { sql, values } = assignments(patch, columns, 2);
    if (sql.length === 0) {
      const session = await this.getSetupSession(id);
      if (!session) throw new Error('setup session not found');
      return session;
    }
    const { rows } = await this.pool.query(`update setup_sessions set ${sql.join(', ')} where id = $1 returning *`, [id, ...values]);
    if (!rows[0]) throw new Error('setup session not found');
    return toSession(rows[0]);
  }

  async deleteSetupSession(id: string): Promise<void> {
    await this.pool.query('delete from setup_sessions where id = $1', [id]);
  }

  async findSetupSessionByPairing(pairingDigest: string): Promise<SetupSession | undefined> {
    const { rows } = await this.pool.query('select * from setup_sessions where pairing_digest = $1 limit 1', [pairingDigest]);
    return rows[0] ? toSession(rows[0]) : undefined;
  }

  async ping(): Promise<void> {
    await this.pool.query('select 1');
  }

  async tallyInboundSince(since: Date): Promise<InboundTally[]> {
    const { rows } = await this.pool.query(
      `select state, outcome, reply_chert_state, count(*)::int as count from inbound_messages
       where received_at >= $1 group by state, outcome, reply_chert_state`, [since]);
    return rows.map(row => ({
      state: row.state as InboundState, outcome: (row.outcome as string) ?? null,
      replyChertState: (row.reply_chert_state as string) ?? null, count: Number(row.count),
    }));
  }

  async listCallsSince(since: Date, limit: number): Promise<CallRecord[]> {
    const { rows } = await this.pool.query('select * from calls where offered_at >= $1 order by offered_at desc limit $2', [since, limit]);
    return rows.map(toCall);
  }
}
