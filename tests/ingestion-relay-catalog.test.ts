import {describe,expect,test} from 'bun:test';
import {validateRelayIdentityObservations,validateRelayCatalog} from '../src/lib/ingestion-snapshot.server';
const a='https://relay.fedi.buzz/tag/gardening',b='https://relay.fedi.buzz/instance/example.org',subs=new Set([a,b]),now=1800000000000;
const row=(actor:string,nativeId:string)=>({actor,nativeId});
describe('relay identity catalog boundary',()=>{
 test('bounded writer accepts distinct conflicting pairs for quarantine, rejects malformed or duplicate pairs',()=>{
   expect(validateRelayIdentityObservations([row(a,'one'),row(a,'two')])).toHaveLength(2);
   for(const raw of [[row(a,'one'),row(a,'one')],[row(a,'bad/id')],[row('https://evil.example','one')],[{...row(a,'one'),token:'bad'}],Array(121).fill(row(a,'one'))])expect(validateRelayIdentityObservations(raw)).toBeNull();
 });
 test('read only exact configured unique actor and native ID pairs and bounded revision deadline',()=>{
   const raw={revision:'a'.repeat(64),expiresAt:now+120000,relays:[row(a,'one'),row(b,'two')]};
   expect(validateRelayCatalog(raw,subs,now)).toEqual(raw);
   for(const value of [{...raw,expiresAt:now},{...raw,relays:[row(a,'one'),row(b,'one')]},{...raw,relays:[row(a,'one'),row(a,'two')]},{...raw,relays:[row('https://relay.fedi.buzz/tag/unknown','one')]},{...raw,owner:'bad'}])expect(validateRelayCatalog(value,subs,now)).toBeNull();
 });
});
