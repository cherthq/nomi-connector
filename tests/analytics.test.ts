import { createApp } from '../src/web/app.js';
import { harness } from './helpers/setup-fakes.js';
import { describe, expect, it } from 'vitest';
import { Analytics, analyticsReport, type AnalyticsRow } from '../src/analytics.js';

describe('visitor analytics', () => {
  it('deduplicates browsers across days and distinguishes unfinished from completed setup', () => {
    const at = new Date('2026-12-04T20:00:00Z');
    const row = (visitorId: string, event: string, count = 1): AnalyticsRow => ({ visitorId, event, day: '2026-12-04', firstAt: at, lastAt: at, count });
    const report = analyticsReport([row('a','view',3),row('a','view',2),row('a','engaged'),row('a','started'),row('a','signed_in'),row('a','error_nomi_key',2),row('b','view'),row('b','started'),row('b','phone'),row('b','complete'),row('c','view'),row('c','existing')],new Date('2026-12-04T21:00:00Z'));
    expect(report.visitors).toBe(3); expect(report.pageViews).toBe(7);
    expect(report.started).toBe(2); expect(report.completed).toBe(1);
    expect(report.paused).toEqual([{ step:'signed_in', visitors:1 }]);
    expect(report.errors).toEqual([{ step:'nomi_key', occurrences:2, visitors:1 }]);
    expect(JSON.stringify(report)).not.toContain('visitorId');
  });
});

it('requires a signed browser cookie, excludes bots and privacy opt-outs, and protects reports', async () => {
  const h = harness();
  const analytics = new Analytics(h.store,h.log,h.now);
  const app = createApp({ ...h, clock:h.now, analytics });
  const origin = h.config.publicOrigin;
  const visit = await app.request('/',{headers:{'user-agent':'Mozilla/5.0 Browser'}});
  const cookie = visit.headers.getSetCookie().find(x => x.includes('nomi_visitor='))!.split(';')[0]!;
  expect(visit.headers.getSetCookie().join(' ')).toContain('HttpOnly');
  expect((await analytics.report()).visitors).toBe(0);
  const post = (body: unknown, headers: Record<string,string> = {}) => app.request('/analytics/event',{
    method:'POST',headers:{origin,cookie,'user-agent':'Mozilla/5.0 Browser','content-type':'application/json',...headers},body:JSON.stringify(body),
  });
  expect((await post({event:'view'},{origin:'https://foreign.example'})).status).toBe(404);
  expect((await post({event:'view',key:'must-not-store'})).status).toBe(400);
  await post({event:'view'},{'user-agent':'Discordbot/2.0'});
  await post({event:'view'},{dnt:'1'});
  await post({event:'view'},{'sec-gpc':'1'});
  await post({event:'view'},{cookie:'nomi_visitor=forged'});
  await analytics.flush(); expect((await analytics.report()).visitors).toBe(0);
  await post({event:'view'}); await post({event:'view'}); await post({event:'engaged'});
  await analytics.flush();
  expect(await analytics.report()).toMatchObject({visitors:1,pageViews:2,engaged:1});
  expect((await app.request('/operator/analytics')).status).toBe(404);
  h.config.operatorToken='private-test-token-for-analytics-123456';
  const report = await app.request('/operator/analytics',{headers:{authorization:`Bearer ${h.config.operatorToken}`}});
  expect(report.status).toBe(200); expect(await report.json()).toMatchObject({visitors:1});
  const off = await app.request('/?analytics=off',{headers:{cookie}});
  expect(await off.text()).toContain('data-analytics="0"');
  expect(off.headers.getSetCookie().join(' ')).toContain('nomi_no_analytics=1');
});

it('does not interrupt setup when the analytics database fails', async () => {
  const h = harness();
  h.store.recordAnalytics = async () => { throw new Error('store unavailable'); };
  const analytics = new Analytics(h.store,h.log,h.now);
  analytics.record('88888888-8888-4888-8888-888888888888','view');
  await analytics.flush();
  expect(h.logs.join(' ')).toContain('analytics_write_failed');
  const app=createApp({...h,clock:h.now,analytics});
  const visit=await app.request('/');
  const cookie=visit.headers.getSetCookie().find(x=>x.includes('nomi_visitor='))!.split(';')[0]!;
  const response=await app.request('/setup/start',{method:'POST',headers:{origin:h.config.publicOrigin,cookie}});
  expect(response.status).toBe(200);
  await analytics.flush();
  expect(await h.store.listBindings(['setup'])).toHaveLength(1);
});
