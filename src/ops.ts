import type { OperatorSummary } from './core/setup.js';
import type { Logger } from './log.js';
import type { CallRecord, CallState, InboundTally, Store } from './store/types.js';

/**
 * Operations views: the readiness check and the operator's counts.
 *
 * Everything here is counts, codes and timings. No phone number, no message or reply text, no Nomi name and no
 * credential leaves this module; the only identifiers the operator sees are binding ids, from the setup summary.
 */

/** The operator view covers the last 24 hours of texts and calls. */
export const WINDOW_HOURS = 24;
/** How long the readiness check waits for the store before it answers 503. */
export const READY_TIMEOUT_MS = 2_000;
/** A readiness answer is reused for this long, so a burst of probes costs the store one query. */
export const READY_REUSE_MS = 1_000;
/** At most this many calls feed the call counts and timings; `capped` says when the window held more. */
export const CALLS_CAP = 5_000;

export interface OpsDeps {
  store: Store;
  log: Logger;
  /** The supervisor's running message loops and line holders. */
  running?: () => { loops: number; holders: number };
  clock?: () => Date;
  /** Process uptime in seconds. */
  uptime?: () => number;
  /** Where the build commit is read from (`RAILWAY_GIT_COMMIT_SHA`, else `BUILD_COMMIT`). */
  env?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
}

export interface Readiness {
  ok: boolean;
  store: 'ok' | 'timeout' | 'error';
}

export interface Tally {
  total: number;
  by_outcome: Record<string, number>;
}

export interface TextCounts {
  total: number;
  /** Not finished: queued, waiting for Nomi, or waiting for Chert to take the reply. */
  open: number;
  replied: number;
  /** Nomi may hold the text; it is never resent. */
  uncertain: Tally;
  /** Chert could not say whether it sent the reply; it is never resent with a new key. */
  reply_unknown: number;
  failed: Tally;
  expired: number;
  skipped: number;
}

export interface ReplyCounts {
  /** Chert accepted the reply; `chert_states` says how Chert reported it. */
  sent: number;
  /** Nomi answered and the reply waits for Chert. */
  pending: number;
  /** Chert's answer was lost; the reply is not sent again with a new key. */
  unknown: number;
  chert_states: Record<string, number>;
}

export interface MetricStat {
  calls: number;
  median: number;
  max: number;
}

export interface CallCounts {
  total: number;
  /** True when the window held more calls than were read. */
  capped: boolean;
  /** Calls by state, each with its decline or end reasons. */
  states: Partial<Record<CallState, Tally>>;
  /** Median and max across calls of each per-call metric (`turns`, `greeting_ms`, `first_audio_p50_ms`, ...). */
  metrics: Record<string, MetricStat>;
}

export interface Activity {
  at: string;
  window_hours: number;
  process: { uptime_s: number; commit: string | null; node: string };
  supervisor: { loops: number; holders: number } | null;
  texts: TextCounts;
  replies: ReplyCounts;
  calls: CallCounts;
}

const CODE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const METRIC = /^[a-z0-9_]{1,64}$/;

/** A stored code as a count key. Anything that is not a short code becomes `other`, so no free text reaches the view. */
export function codeKey(value: string | null): string {
  if (value === null || value === '') return 'none';
  return CODE.test(value) ? value : 'other';
}

/** The build's commit from the platform or the build, when it looks like a git commit id. */
export function buildCommit(env: NodeJS.ProcessEnv): string | null {
  for (const name of ['RAILWAY_GIT_COMMIT_SHA', 'BUILD_COMMIT']) {
    const value = env[name]?.trim();
    if (value && /^[0-9a-f]{7,40}$/i.test(value)) return value.toLowerCase();
  }
  return null;
}

/** The middle value; the mean of the two middle values for an even count. */
export function median(values: number[]): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const add = (map: Record<string, number>, key: string, n = 1) => { map[key] = (map[key] ?? 0) + n; };
const tally = (): Tally => ({ total: 0, by_outcome: {} });

export function countTexts(tallies: InboundTally[]): TextCounts {
  const texts: TextCounts = { total: 0, open: 0, replied: 0, uncertain: tally(), reply_unknown: 0, failed: tally(), expired: 0, skipped: 0 };
  for (const { state, outcome, count } of tallies) {
    texts.total += count;
    switch (state) {
      case 'queued': case 'nomi_pending': case 'reply_pending': texts.open += count; break;
      case 'replied': texts.replied += count; break;
      case 'reply_unknown': texts.reply_unknown += count; break;
      case 'expired': texts.expired += count; break;
      case 'skipped': texts.skipped += count; break;
      case 'nomi_uncertain': texts.uncertain.total += count; add(texts.uncertain.by_outcome, codeKey(outcome), count); break;
      case 'failed': texts.failed.total += count; add(texts.failed.by_outcome, codeKey(outcome), count); break;
    }
  }
  return texts;
}

export function countReplies(tallies: InboundTally[]): ReplyCounts {
  const replies: ReplyCounts = { sent: 0, pending: 0, unknown: 0, chert_states: {} };
  for (const { state, replyChertState, count } of tallies) {
    if (state === 'replied') { replies.sent += count; add(replies.chert_states, codeKey(replyChertState), count); }
    else if (state === 'reply_pending') replies.pending += count;
    else if (state === 'reply_unknown') replies.unknown += count;
  }
  return replies;
}

export function countCalls(calls: CallRecord[], cap: number): CallCounts {
  const out: CallCounts = { total: calls.length, capped: calls.length >= cap, states: {}, metrics: {} };
  const samples: Record<string, number[]> = {};
  for (const call of calls) {
    const state = (out.states[call.state] ??= tally());
    state.total += 1;
    add(state.by_outcome, codeKey(call.reason));
    for (const [name, value] of Object.entries(call.metrics ?? {})) {
      if (!METRIC.test(name) || typeof value !== 'number' || !Number.isFinite(value)) continue;
      (samples[name] ??= []).push(value);
    }
  }
  for (const name of Object.keys(samples).sort()) {
    const values = samples[name]!;
    out.metrics[name] = { calls: values.length, median: Math.round(median(values)), max: Math.round(Math.max(...values)) };
  }
  return out;
}

/** The short form for `/operator/summary`: totals only, one line of numbers per area. */
export function compactSummary(bindings: Pick<OperatorSummary, 'states' | 'reasons'>, activity: Activity) {
  const { texts, replies, calls } = activity;
  const callStates: Record<string, number> = {};
  for (const [state, counts] of Object.entries(calls.states)) callStates[state] = counts.total;
  const pick = (stat: keyof MetricStat) =>
    Object.fromEntries(Object.entries(calls.metrics).map(([name, value]) => [name, value[stat]]));
  return {
    at: activity.at,
    commit: activity.process.commit,
    uptime_s: activity.process.uptime_s,
    loops: activity.supervisor?.loops ?? null,
    holders: activity.supervisor?.holders ?? null,
    bindings: bindings.states,
    attention: bindings.reasons,
    texts_24h: {
      total: texts.total, open: texts.open, replied: texts.replied, uncertain: texts.uncertain.total, reply_unknown: texts.reply_unknown,
      failed: texts.failed.total, expired: texts.expired, skipped: texts.skipped,
    },
    replies_24h: { sent: replies.sent, pending: replies.pending, unknown: replies.unknown },
    calls_24h: { total: calls.total, capped: calls.capped, states: callStates, median: pick('median'), max: pick('max') },
  };
}

export class Ops {
  private readonly commit: string | null;
  private readonly timeoutMs: number;
  private checking: Promise<Readiness> | undefined;
  /** A ping still out after a timeout: the next check waits on it instead of sending another. */
  private pinging: Promise<'ok'> | undefined;
  private last: { at: number; result: Readiness } | undefined;

  constructor(private readonly deps: OpsDeps) {
    this.commit = buildCommit(deps.env ?? process.env);
    this.timeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS;
  }

  private now(): Date {
    return this.deps.clock?.() ?? new Date();
  }

  /**
   * Whether the store answers a trivial query within the timeout. One check runs at a time, its answer is reused for a
   * second, and a hung store holds at most one ping, so readiness probes cannot exhaust the store's connections. The
   * answer names no host and no error text.
   */
  ready(): Promise<Readiness> {
    const at = this.now().getTime();
    if (this.last && at - this.last.at >= 0 && at - this.last.at < READY_REUSE_MS) return Promise.resolve(this.last.result);
    this.checking ??= this.check()
      .then(result => { this.last = { at: this.now().getTime(), result }; return result; })
      .finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async check(): Promise<Readiness> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), this.timeoutMs); });
    try {
      this.pinging ??= this.deps.store.ping().then(() => 'ok' as const).finally(() => { this.pinging = undefined; });
      const outcome = await Promise.race([this.pinging, timeout]);
      if (outcome === 'timeout') this.deps.log.warn('readiness_store_timeout', { timeout_ms: this.timeoutMs });
      return { ok: outcome === 'ok', store: outcome };
    } catch (error) {
      this.deps.log.warn('readiness_store_failed', { error });
      return { ok: false, store: 'error' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Texts, replies and calls of the last 24 hours, the supervisor's running work, and the process. */
  async activity(): Promise<Activity> {
    const now = this.now();
    const since = new Date(now.getTime() - WINDOW_HOURS * 3_600_000);
    const [tallies, calls] = await Promise.all([
      this.deps.store.tallyInboundSince(since),
      this.deps.store.listCallsSince(since, CALLS_CAP),
    ]);
    return {
      at: now.toISOString(),
      window_hours: WINDOW_HOURS,
      process: { uptime_s: Math.floor(this.deps.uptime?.() ?? process.uptime()), commit: this.commit, node: process.version },
      supervisor: this.deps.running?.() ?? null,
      texts: countTexts(tallies),
      replies: countReplies(tallies),
      calls: countCalls(calls, CALLS_CAP),
    };
  }
}
