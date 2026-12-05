import { describe,expect,it } from 'vitest';
import { ChertControl } from '../src/chert/control.js';
import { harness,signedIn,NOMI_KEY,NOMI_A,ready,OWNER_PHONE,TOKENS } from './helpers/setup-fakes.js';
describe('Nomi authorization transport',()=>{
 it('uses the scoped gateway and preserves message idempotency',async()=>{
  const seen:Request[]=[];
  const client=new ChertControl('https://chert.example',async(input,init)=>{
   seen.push(new Request(input,init));return Response.json({data:{id:'message',state:'sent'}});
  });
  await client.sendSharedMessage('fna_'+'a'.repeat(43),'unused-project',{lineId:'line',recipient:'+15550000100',text:'hello'},'same-key');
  expect(new URL(seen[0]!.url).pathname).toBe('/api/v1/nomi/request');
  expect(await seen[0]!.json()).toMatchObject({method:'POST',path:'/api/v1/shared-messages',idempotency_key:'same-key'});
  expect(seen[0]!.headers.has('x-chert-project-id')).toBe(false);
 });
});
describe('simple signup compatibility',()=>{
 it('verifies once, selects Nomi, and reaches ready without a Chert key',async()=>{
  const h=harness({voice:true});h.config.simpleSignup=true;
  const session=await signedIn(h);
  expect((await h.setup.view(session)).step).toBe('nomi_key');
  expect(await h.store.getSecret(session.bindingId,'chert_api_key')).toBeUndefined();
  expect(await h.secrets.get(session.bindingId,'owner_phone')).toBe(OWNER_PHONE);
  await h.setup.setNomiKey(session,NOMI_KEY);
  await h.setup.chooseNomi(session,NOMI_A,'coral');
  expect(await h.setup.view(session)).toMatchObject({step:'status',state:'ready',calls:'on',limited:false,managedAuthorization:true});
  expect(h.chert.calls.filter(c=>c.path.includes('/onboarding'))).toHaveLength(0);
  await h.setup.disconnect(session.bindingId);
  expect(await h.store.getSecret(session.bindingId,'chert_grant')).toBeUndefined();
  expect(h.chert.find('POST','/api/v1/nomi/revoke')).toHaveLength(1);
 });
 it('upgrades an existing paired connection without replacing its Nomi or call binding',async()=>{
  const h=harness({voice:true});const previous=await ready(h);
  const before=await h.store.getBinding(previous.bindingId);
  h.config.simpleSignup=true;
  const next=await signedIn(h);
  expect(next.bindingId).toBe(previous.bindingId);
  expect(await h.store.getBinding(next.bindingId)).toMatchObject({nomiId:before!.nomiId,connectorBindingId:before!.connectorBindingId,state:'ready'});
  expect(next.phoneVerifiedAt).not.toBeNull();
 });
 it('refreshes once for parallel readers and never falls back to an old API key',async()=>{
  const h=harness();h.config.simpleSignup=true;const session=await signedIn(h);
  const g=JSON.parse((await h.secrets.get(session.bindingId,'chert_grant'))!);g.expiresAt=0;
  await h.secrets.set(session.bindingId,'chert_grant',JSON.stringify(g));
  await h.secrets.set(session.bindingId,'chert_api_key',TOKENS.apiKey);
  expect(await Promise.all([h.secrets.get(session.bindingId,'chert_login'),h.secrets.get(session.bindingId,'chert_api_key')])).toEqual([g.access,g.access]);
  expect(h.chert.find('POST','/api/v1/nomi/refresh')).toHaveLength(1);
  await h.secrets.set(session.bindingId,'chert_grant',JSON.stringify(g));h.chert.login='expired';
  await expect(h.secrets.get(session.bindingId,'chert_api_key')).rejects.toThrow();
 });
});
