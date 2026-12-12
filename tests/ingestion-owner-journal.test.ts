import {ingestionJournalIntentSchema} from '../src/lib/ingestion-feed-intent';
import {describe,expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {ownerJournalScope,mintOwnerJournalReceipt,verifyOwnerJournalReceipt,projectOwnerJournal,OWNER_JOURNAL_RECEIPT_MS} from '../src/lib/ingestion-owner-journal.server';
import {bindOwnerJournalReceipt,captureRollingOwnerJournal,completeRollingOwnerJournal} from '../src/lib/ingestion-owner-journal-runtime.server';
import {validateVersionedIngestionSnapshot} from '../src/lib/ingestion-snapshot.server';
import type {SpotlightModeration} from '../src/lib/spotlight-curation';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const h=(n:number)=>n.toString(16).padStart(64,'0');
const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const now=1000000,key=new Uint8Array(32).fill(12);
const policy:SpotlightModeration={domainCoverage:'complete',blockedHandles:[],mutedHandles:[],blockedIds:[],mutedIds:[],blockedDomains:[]};
const context={owner:uid(1),session:uid(2),generation:uid(3),grantHash:h(7),config:h(8),policy};
const scope=ownerJournalScope(key,context)!;
const receipt=()=>mintOwnerJournalReceipt(key,scope,h(1),[h(10),h(11)],now+OWNER_JOURNAL_RECEIPT_MS,now)!;
const delta=(a:number,b:number,add:string[]=[],change:string[]=[],remove:string[]=[])=>({state:'delta',previous:h(a),revision:h(b),changes:{add,change,remove}});
const current=(n:number)=>({state:'current',revision:h(n)});
describe('owner-scoped withdrawal receipts',()=>{
  test('scope binds exact owner, session, generation, grant, config and complete policy',()=>{
    expect(scope).toMatch(/^[a-f0-9]{64}$/);
    for(const changed of [{owner:uid(9)},{session:uid(9)},{generation:uid(9)},{grantHash:h(9)},{config:h(9)},{policy:{...policy,blockedDomains:['example.org']}}])
      expect(ownerJournalScope(key,{...context,...changed})).not.toBe(scope);
    expect(ownerJournalScope(key,{...context,policy:{...policy,domainCoverage:'unavailable'}})).toBeNull();
    expect(ownerJournalScope(key,{...context,session:null})).toBeNull();
    expect(ownerJournalScope(key,{...context,policy:{...policy,mutedIds:Array(8193).fill('x')}})).toBeNull();
    const a=ownerJournalScope(key,{...context,policy:{...policy,blockedDomains:['a.example','b.example','a.example']}});
    const b=ownerJournalScope(key,{...context,policy:{...policy,blockedDomains:['b.example','a.example']}});
    expect(a).toBe(b);
  });
  test('signature, key rotation, expiration and bounds fail closed',()=>{
    const token=receipt();expect(verifyOwnerJournalReceipt(key,token,now)?.identities).toEqual([h(10),h(11)]);
    const [payload,sig]=token.split('.');
    const forged=Buffer.from(JSON.stringify({...verifyOwnerJournalReceipt(key,token,now),identities:[h(12)]})).toString('base64url')+'.'+sig;
    for(const bad of [forged,payload+'.'+h(0),token+'x','x'.repeat(1025),null])expect(verifyOwnerJournalReceipt(key,bad,now)).toBeNull();
    expect(verifyOwnerJournalReceipt(new Uint8Array(32).fill(13),token,now)).toBeNull();
    expect(verifyOwnerJournalReceipt(key,token,now+OWNER_JOURNAL_RECEIPT_MS)).toBeNull();
    expect(mintOwnerJournalReceipt(key,scope,h(1),[h(1),h(1)],now+1000,now)).toBeNull();
    expect(mintOwnerJournalReceipt(key,scope,h(1),[h(1),h(2),h(3),h(4)],now+1000,now)).toBeNull();
  });
  test('only previously proven withdrawals survive a multi-revision projection; expiry never extends',async()=>{
    const answers=[delta(1,2,[h(20)],[h(10),h(21)],[]),delta(2,3,[h(10),h(22)],[],[h(23)]),current(3)];
    const calls:string[]=[];
    const result=await projectOwnerJournal(key,receipt(),scope,()=>true,async after=>{calls.push(after);return answers.shift();},()=>now+10);
    expect(calls).toEqual([h(1),h(2),h(3)]);
    expect(result.state).toBe('delta');if(result.state!=='delta')throw Error('expected delta');
    expect(result.withdraw).toEqual([h(10)]);expect(result.needsRead).toBe(true);
    const next=verifyOwnerJournalReceipt(key,result.receipt,now+10)!;
    expect(next.identities).toEqual([h(11)]);expect(next.revision).toBe(h(3));expect(next.expiresAt).toBe(now+OWNER_JOURNAL_RECEIPT_MS);
    expect(JSON.stringify(result)).not.toContain(h(21));expect(JSON.stringify(result)).not.toContain(h(23));
  });
  test('foreign scope, expired or forged proof cannot probe the journal',async()=>{
    let calls=0;const read=async()=>{calls++;return current(1);};
    for(const [token,s,t] of [[receipt(),h(9),now],['forged',scope,now],[receipt(),scope,now+OWNER_JOURNAL_RECEIPT_MS]] as const)
      expect(await projectOwnerJournal(key,token,s,()=>true,read,()=>t)).toEqual({state:'reset'});
    expect(calls).toBe(0);
  });
  test('gap, cycle, malformed, budget exhaustion and in-flight policy withdrawal reset',async()=>{
    for(const answers of [[{state:'reset',revision:h(2)}],[delta(1,2),delta(2,1)],[delta(9,2)],[delta(1,2),delta(2,3),delta(3,4),delta(4,5)],[null]]){
      let calls=0;
      expect(await projectOwnerJournal(key,receipt(),scope,()=>true,async()=>{calls++;return answers.shift();},()=>now)).toEqual({state:'reset'});
      expect(calls).toBeLessThanOrEqual(4);
    }
    let allowed=true;
    expect(await projectOwnerJournal(key,receipt(),scope,()=>allowed,async()=>{allowed=false;return current(1);},()=>now)).toEqual({state:'reset'});
    expect(await projectOwnerJournal(key,receipt(),scope,()=>true,async()=>current(1),()=>now)).toEqual({state:'current',revision:h(1)});
  });
  test('receipt issuance requires exact rolling membership and native current public identity',()=>{
    const uri='https://example.org/posts/1',actor='https://example.org/users/a';
    const candidate={objectId:uri,actorId:actor,handle:'a@example.org',statusId:'native1',observedAt:'2026-12-04T00:00:00Z'};
    const row={uri,id:'native1',visibility:'public',account:{id:'author1',uri:actor,acct:'a@example.org'}};
    const entry={item:{id:'story1',source:'Bonfire' as const,title:'Story',description:'Text',url:'https://example.org/article',provider:'example.org',sourceComplete:true,sourceAccounts:[{id:'author1',handle:'a@example.org',actorUrl:actor}]},subject:{id:'subject1',statusId:'native1',paragraphs:['Text']}};
    const ordinary:IngestionSpotlightResult={items:[entry],moderation:true};
    const snap={revision:h(1),expiresAt:now+1000,candidates:[candidate],limited:false};
    const bound=bindOwnerJournalReceipt(key,scope,ordinary,[row],snap,policy,now);
    const expected=createHash('sha256').update(uri,'utf8').digest('hex');
    expect(bound.items[0].identityHash).toBe(expected);
    expect(verifyOwnerJournalReceipt(key,bound.sync!.receipt,now)?.identities).toEqual([expected]);
    expect(bound.sync?.expiresAt).toBe(now+1000);
    expect(bindOwnerJournalReceipt(key,scope,ordinary,[row],{...snap,candidates:[]},policy,now)).toBe(ordinary);
    expect(bindOwnerJournalReceipt(key,scope,ordinary,[{...row,visibility:'private'}],snap,policy,now)).toBe(ordinary);
    expect(bindOwnerJournalReceipt(key,scope,ordinary,[row,row],snap,policy,now)).toBe(ordinary);
    expect(bindOwnerJournalReceipt(key,scope,ordinary,[row],snap,{...policy,blockedDomains:['example.org']},now)).toBe(ordinary);
    expect(validateVersionedIngestionSnapshot(snap,now)).toEqual(snap);
    expect(validateVersionedIngestionSnapshot({...snap,expiresAt:now},now)).toBeNull();
  });
  test('pre-hydration capture cannot issue a receipt for a changed head, expired snapshot, withdrawn policy or rotated key',async()=>{
    const uri='https://example.org/posts/1',actor='https://example.org/users/a';
    const candidate={objectId:uri,actorId:actor,handle:'a@example.org',statusId:'native1',observedAt:'2026-12-04T00:00:00Z'};
    const row={uri,id:'native1',visibility:'public',account:{id:'author1',uri:actor,acct:'a@example.org'}};
    const ordinary:IngestionSpotlightResult={items:[{item:{id:'story1',source:'Bonfire',title:'Story',description:'Text',url:'https://example.org/article',provider:'example.org',sourceComplete:true,sourceAccounts:[{id:'author1',handle:'a@example.org',actorUrl:actor}]},subject:{id:'subject1',statusId:'native1',paragraphs:['Text']}}],moderation:true};
    const snapshot={revision:h(1),expiresAt:now+1000,candidates:[candidate],limited:false};
    let current=true,activeKey:Uint8Array|null=key,reads=0,time=now;
    const capture=await captureRollingOwnerJournal(context.config,context.owner,context.session,{access_token:'fixture',cache_generation:context.generation},policy,()=>current,{key:()=>activeKey,snapshot:async()=>snapshot,scope:async()=>scope});
    expect(capture?.snapshot).toBe(snapshot);
    const complete=(revision:()=>Promise<string|null>)=>completeRollingOwnerJournal(capture,ordinary,[row],policy,()=>current,{key:()=>activeKey,revision:async()=>{reads++;return revision();},now:()=>time});
    expect(await complete(async()=>h(2))).toBe(ordinary);
    expect(await complete(async()=>null)).toBe(ordinary);
    expect(await complete(async()=>{current=false;return h(1);})).toBe(ordinary);
    current=true;
    expect(await complete(async()=>{activeKey=new Uint8Array(32).fill(9);return h(1);})).toBe(ordinary);
    activeKey=key;
    expect(await complete(async()=>{time=now+1000;return h(1);})).toBe(ordinary);
    time=now;
    const good=await complete(async()=>h(1));expect(good.sync?.revision).toBe(h(1));expect(reads).toBe(6);
    expect(await captureRollingOwnerJournal(context.config,context.owner,context.session,{access_token:'fixture'},policy,()=>true,{key:()=>null,snapshot:async()=>{throw Error('disabled must not read');},scope:async()=>scope})).toBeNull();
  });
  test('receipt capture precedes native hydration and exact committed check follows it',()=>{
    const s=readFileSync('src/lib/spotlight.functions.ts','utf8');
    const route=s.slice(s.indexOf('export const getViewerIngestionSpotlight'),s.indexOf('export const getViewerIngestionJournal'));
    expect(route.indexOf('await captureRollingOwnerJournal(')).toBeLessThan(route.indexOf('await hydrateIngestionCandidates('));
    expect(route.indexOf('await completeRollingOwnerJournal(')).toBeGreaterThan(route.indexOf('await hydrateIngestionCandidates('));
    const revision=readFileSync('src/lib/ingestion-live-revision.server.ts','utf8');
    expect(revision).toContain("await readRevisionRpc('atlas_ingestion_revision',config)");
  });
  test('route requires current owner policy and grant; request cannot nominate arbitrary hashes',()=>{
    const s=readFileSync('src/lib/spotlight.functions.ts','utf8');
    const route=s.slice(s.indexOf('export const getViewerIngestionJournal'));
    expect(route).toContain('.middleware([requireSupabaseAuth])');
    expect(route).toContain('ingestionJournalIntentSchema.parse(data)');
    const intent={expectedAtlasUserId:context.owner,receipt:'proof'};
    expect(ingestionJournalIntentSchema.safeParse(intent).success).toBe(true);
    expect(ingestionJournalIntentSchema.safeParse({...intent,receipt:''}).success).toBe(false);
    expect(ingestionJournalIntentSchema.safeParse({...intent,receipt:'x'.repeat(1025)}).success).toBe(false);
    expect(ingestionJournalIntentSchema.safeParse({...intent,identities:[h(1)]}).success).toBe(false);
    expect(ingestionJournalIntentSchema.safeParse({...intent,revision:h(1)}).success).toBe(false);
    expect(route).toContain('assertFedizenSessionIntent(data.expectedAtlasUserId,context.userId)');
    expect(route.indexOf('verifyOwnerJournalReceipt(key,data.receipt)')).toBeLessThan(route.indexOf('tokenFor(context.userId)'));
    expect(route).toContain('ownerPersonalRead<OwnerJournalResponse>(context.userId,connected');
    expect(route).toContain('readDiscoveryOwnerPolicy(context.userId,connected)');
    expect(route).toContain('context.claims.session_id');
    expect(route).not.toContain('data.identities');expect(route).not.toContain('data.revision');
  });
});
