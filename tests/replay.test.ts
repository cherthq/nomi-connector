import { runInNewContext } from 'node:vm';
import { describe,expect,it } from 'vitest';
import { replayScript,REPLAY_PATH } from '../src/web/replay.js';
import { createApp } from '../src/web/app.js';
import { Analytics } from '../src/analytics.js';
import { harness } from './helpers/setup-fakes.js';
import { loadConfig } from '../src/config.js';
const replay={token:'phc_testPublicProjectToken',host:'https://us.i.posthog.com'};
function browser(navigator:Record<string,unknown>={}) {
  let options:any, script:any;
  const events:any[]=[];
  const client={capture:(...args:any[])=>events.push(args),init:(_key:string,opts:any)=>{options=opts;opts.loaded(client);}};
  const document={body:{dataset:{step:'chert_key'}},createElement:()=>({}),head:{append:(el:unknown)=>{script=el;}},addEventListener:()=>{}};
  runInNewContext(replayScript(replay,'https://connector.example','nonce'),{navigator,document,window:{posthog:client},URL,Element:class {}});
  script?.onload();
  return {options,script,events};
}
describe('private session replay',()=>{
  it('does not load the recorder for browser privacy signals',()=>{
    expect(browser({doNotTrack:'1'}).script).toBeUndefined();
    expect(browser({globalPrivacyControl:true}).script).toBeUndefined();
  });
  it('records fixed setup stages without account identity, input values or arbitrary attributes',()=>{
    const {options,events}=browser();
    expect(events).toEqual([['$pageview'],['nomi_setup_step',{step:'chert_key'}]]);
    expect(options).toMatchObject({person_profiles:'never',autocapture:false,ip:false,enable_recording_console_log:false,capture_performance:false,capture_exceptions:false});
    const r=options.session_recording;
    expect(r).toMatchObject({maskAllInputs:true,recordHeaders:false,recordBody:false,captureCanvas:{recordCanvas:false},captureJsonLd:false});
    for(const secret of ['ftk_privateExample','+14155550100','private companion','PAIRCODE']) {
      expect(r.maskInputFn(secret)).not.toContain(secret);
      expect(r.maskTextFn(secret,{closest:()=>null})).not.toContain(secret);
      for(const name of ['value','content','href','src','data-to','data-initial','nonce','aria-label']) expect(r.maskAttributeFn(name,secret)).not.toContain(secret);
    }
    expect(r.maskTextFn('Save key',{closest:()=>({})})).toBe('Save key');
    expect(r.maskCapturedNetworkRequestFn({name:'https://connector.example/?token=secret#secret'}).name).toBe('https://connector.example/');
    const payload=options.before_send({event:'nomi_setup_result',properties:{token:replay.token,$current_url:'https://connector.example/?secret', $referrer:'secret', $set:{email:'secret'},$title:'secret',$session_id:'session',step:'chert_key',ok:false}});
    expect(JSON.stringify(payload)).not.toContain('secret');
    expect(payload.properties).toMatchObject({token:replay.token,app:'nomi-connector',step:'chert_key',ok:false,$session_id:'session'});
    expect(options.before_send({event:'$exception',properties:{}})).toBeNull();
  });
  it('requires explicit configuration and honors server opt-outs while preserving the strict script policy',async()=>{
    const h=harness();const analytics=new Analytics(h.store,h.log,h.now);
    let app=createApp({...h,clock:h.now,analytics});
    expect(await (await app.request('/')).text()).not.toContain('phc_test');
    h.config.replay=replay;app=createApp({...h,clock:h.now,analytics});
    const response=await app.request('/');const text=await response.text();
    expect(text).toContain(replay.token);expect(text).toContain('Inputs and personal details are masked');
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com");
    expect(response.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    for (const headers of [{dnt:'1'},{'sec-gpc':'1'},{cookie:'nomi_no_analytics=1'},{'user-agent':'Discordbot'}] as Array<Record<string,string>>) {
      expect(await (await app.request('/',{headers})).text()).not.toContain(replay.token);
    }
    expect(await (await app.request('/?analytics=off')).text()).not.toContain(replay.token);
    expect((await app.request(REPLAY_PATH)).status).toBe(200);
  });
  it('rejects incomplete or unsafe ingestion configuration',()=>{
    const base={CONNECTOR_SEAL_KEY:Buffer.alloc(32,1).toString('base64')};
    expect(loadConfig(base).replay).toBeUndefined();
    expect(()=>loadConfig({...base,POSTHOG_PROJECT_TOKEN:replay.token})).toThrow('POSTHOG_HOST');
    expect(()=>loadConfig({...base,POSTHOG_PROJECT_TOKEN:replay.token,POSTHOG_HOST:'https://attacker.example'})).toThrow('POSTHOG_HOST');
    expect(loadConfig({...base,POSTHOG_PROJECT_TOKEN:replay.token,POSTHOG_HOST:replay.host}).replay).toEqual(replay);
  });
});
