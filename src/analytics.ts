import type { Store } from './store/types.js';
import type { Logger } from './log.js';

export const MILESTONES = ['view','started','signed_in','chert_key','nomi_key','chosen','phone','complete'] as const;
export const ANALYTICS_EVENTS = [...MILESTONES,'engaged','existing','trial_line','trial_verify','error_start','error_trial_line','error_chert_key','error_nomi_key','error_nomi','error_phone','error_pair_code'] as const;
export type AnalyticsEvent = typeof ANALYTICS_EVENTS[number];
export interface AnalyticsRow { visitorId: string; event: string; day: string; firstAt: Date; lastAt: Date; count: number }
export interface AnalyticsInput { visitorId: string; event: AnalyticsEvent; at: Date }

/** Counts browser IDs, not people. Returning accounts cannot become new conversions just by opening status. */
export function analyticsReport(rows: AnalyticsRow[], now: Date) {
  const visitors = new Map<string, { events: Set<string>; lastAt: number }>();
  const errors = new Map<string, { occurrences: number; ids: Set<string> }>();
  const days = new Map<string, { ids: Set<string>; pageViews: number }>();
  for (const row of rows) {
    const v = visitors.get(row.visitorId) ?? { events: new Set<string>(), lastAt: 0 };
    v.events.add(row.event); v.lastAt = Math.max(v.lastAt, row.lastAt.getTime()); visitors.set(row.visitorId, v);
    if (row.event === 'view') {
      const d = days.get(row.day) ?? { ids: new Set<string>(), pageViews: 0 };
      d.ids.add(row.visitorId); d.pageViews += row.count; days.set(row.day, d);
    }
    if (row.event.startsWith('error_')) {
      const key = row.event.slice(6), e = errors.get(key) ?? { occurrences: 0, ids: new Set<string>() };
      e.occurrences += row.count; e.ids.add(row.visitorId); errors.set(key, e);
    }
  }
  const all = [...visitors.values()];
  const cohort = all.filter(v => v.events.has('started') && !v.events.has('existing'));
  const completed = (v: typeof all[number]) => v.events.has('phone') && v.events.has('complete');
  const count = (event: string) => all.filter(v => v.events.has(event)).length;
  const paused = new Map<string, number>();
  for (const v of cohort) {
    if (completed(v) || now.getTime() - v.lastAt < 30 * 60_000) continue;
    let step: string = [...MILESTONES].reverse().find(s => s !== 'complete' && v.events.has(s)) ?? 'started';
    if (step === 'signed_in') { if (v.events.has('trial_verify')) step='trial_verify'; else if (v.events.has('trial_line')) step='trial_line'; }
    paused.set(step, (paused.get(step) ?? 0) + 1);
  }
  return {
    at: now.toISOString(), visitors: count('view'), engaged: count('engaged'),
    pageViews: rows.filter(r => r.event === 'view').reduce((n, r) => n + r.count, 0),
    started: cohort.length, completed: cohort.filter(completed).length,
    activeSetups: cohort.filter(v => !completed(v) && now.getTime() - v.lastAt < 30 * 60_000).length,
    returningAccounts: count('existing'),
    milestones: MILESTONES.map(step => ({ step, visitors: step === 'view' ? count('view') : cohort.filter(v => v.events.has(step) && (step !== 'complete' || completed(v))).length })),
    paused: [...paused].map(([step, visitors]) => ({ step, visitors })),
    errors: [...errors].map(([step, e]) => ({ step, occurrences: e.occurrences, visitors: e.ids.size })),
    daily: [...days].sort(([a],[b]) => a.localeCompare(b)).map(([day,d]) => ({ day, visitors: d.ids.size, pageViews: d.pageViews })),
  };
}

export class Analytics {
  private readonly pending = new Set<Promise<void>>();
  private readonly seen = new Set<string>();
  private writer: Promise<void> = Promise.resolve();
  constructor(private readonly store: Store, private readonly log: Logger, private readonly now: () => Date = () => new Date()) {}
  record(visitorId: string, event: AnalyticsEvent): void {
    if (!ANALYTICS_EVENTS.includes(event) || this.pending.size >= 128) return;
    const at = this.now(), key = `${visitorId}:${at.toISOString().slice(0,10)}:${event}`;
    const once = event !== 'view' && !event.startsWith('error_');
    if (once && this.seen.has(key)) return;
    if (once) { this.seen.add(key); if (this.seen.size > 20_000) this.seen.delete(this.seen.values().next().value!); }
    const work = this.writer.then(() => this.store.recordAnalytics({ visitorId, event, at })).catch(() => { this.seen.delete(key); this.log.warn('analytics_write_failed'); });
    this.writer = work;
    this.pending.add(work); void work.finally(() => this.pending.delete(work)).catch(() => undefined);
  }
  async flush(): Promise<void> { await Promise.all(this.pending); }
  async report() {
    const now = this.now(), since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 29));
    const rows = await this.store.listAnalytics(since, 50_001);
    return { ...analyticsReport(rows.slice(0,50_000), now), since: since.toISOString(), capped: rows.length > 50_000 };
  }
}
