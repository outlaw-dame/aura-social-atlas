import {describe,expect,test} from 'bun:test';
import {projectFirstFollowedAppend,followedWindowReceipts,followedWindowNextExpiry,pruneFollowedWindows,projectFollowedWindowBatch} from '../src/lib/ingestion-followed-windows';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const now=100000,h=(c:string)=>c.repeat(64),scope=h('a'),rev1=h('b'),rev2=h('c'),rev3=h('d');
const entry=(id:string,identity:string):IngestionSpotlightResult['items'][number]=>({item:{id,source:'Bonfire',title:id,description:id,url:'https://example.org/'+id,provider:'example.org'},subject:{id,paragraphs:[id]},identityHash:identity});
const prior:IngestionSpotlightResult={moderation:true,items:[entry('keep',h('1')),entry('remove',h('2'))],sync:{scope,revision:rev1,expiresAt:now+40000,receipt:'old.'+h('e')}};
const addition:IngestionSpotlightResult={moderation:true,coverageLimited:true,items:[entry('new',h('3'))],sync:{scope,revision:rev2,expiresAt:now+90000,receipt:'new.'+h('e')}};
const delta=(previous:string,revision:string,withdraw:string[],receipt:string)=>({state:'delta',previous,revision,withdraw,needsRead:true,receipt});
const answer={state:'append',revision:rev2,withdrawal:delta(rev1,rev2,[h('2')],'survivor.'+h('e')),addition};
describe('ephemeral independently expiring Followed windows',()=>{
 test('atomic append preserves old expiry, permits only new proof-bound records, never exposes combined receipt',()=>{
   const result=projectFirstFollowedAppend(prior,answer,rev2,now-1000,now)!;
   expect(result.items.map(x=>x.item.id)).toEqual(['keep','new']);expect(result.sync).toBeUndefined();
   expect(followedWindowReceipts(result,now)).toEqual({revision:rev2,receipts:['survivor.'+h('e'),'new.'+h('e')]});
   expect(followedWindowNextExpiry(result)).toBe(now+40000);
   expect(followedWindowReceipts({...result},now)).toBeNull();
   expect(projectFirstFollowedAppend(result,answer,rev2,now,now)).toBeNull();
   const remaining=pruneFollowedWindows(result,now+40000)!;
   expect(remaining.items.map(x=>x.item.id)).toEqual(['new']);
   expect(followedWindowNextExpiry(remaining)).toBe(now+90000);
   expect(followedWindowReceipts(remaining,now+40000)?.receipts).toEqual(['new.'+h('e')]);
   expect(pruneFollowedWindows(remaining,now+90000)?.items).toEqual([]);
 });
 test('rejects mixed scopes and revisions, old or withdrawn identities, duplicate UI keys, malformed receipts',()=>{
   for(const bad of [
     {...answer,revision:rev3},
     {...answer,withdrawal:{...answer.withdrawal,revision:rev3}},
     {...answer,addition:{...addition,sync:{...addition.sync!,scope:h('f')}}},
     {...answer,addition:{...addition,items:[entry('new',h('2'))]}},
     {...answer,addition:{...addition,items:[entry('keep',h('3'))]}},
     {...answer,addition:{...addition,sync:undefined}},
     {...answer,addition:{...addition,sync:{...addition.sync!,receipt:answer.withdrawal.receipt}}},
   ])expect(projectFirstFollowedAppend(prior,bad,rev2,now-1000,now)).toBeNull();
 });
 test('two receipt projection is atomic, ordered, and cannot renew either expiry',()=>{
   const result=projectFirstFollowedAppend(prior,answer,rev2,now-1000,now)!;
   const valid={state:'batch',revision:rev3,windows:[delta(rev2,rev3,[],'oldnext.'+h('e')),delta(rev2,rev3,[],'newnext.'+h('e'))]};
   const next=projectFollowedWindowBatch(result,valid,rev3,now+30000)!;
   expect(next.items.map(x=>x.item.id)).toEqual(['keep','new']);expect(followedWindowNextExpiry(next)).toBe(now+40000);
   expect(followedWindowReceipts(next,now+30000)).toEqual({revision:rev3,receipts:['oldnext.'+h('e'),'newnext.'+h('e')]});
   expect(pruneFollowedWindows(next,now+40000)?.items.map(x=>x.item.id)).toEqual(['new']);
   for(const bad of [{...valid,windows:[valid.windows[0],{state:'reset'}]},{...valid,windows:[valid.windows[0]]},{...valid,windows:[valid.windows[0],{...valid.windows[1],withdraw:[h('1')]}]},{...valid,windows:[valid.windows[0],{...valid.windows[1],revision:rev1}]}])expect(projectFollowedWindowBatch(result,bad,rev3,now+30000)).toBeNull();
   expect(projectFollowedWindowBatch(result,valid,rev3,now+40000)).toBeNull();
 });
 test('a new window cannot postpone the ordinary full-read deadline',()=>{
   const result=projectFirstFollowedAppend(prior,answer,rev2,now-90000,now)!;
   expect(followedWindowNextExpiry(result)).toBe(now+30000);
   expect(pruneFollowedWindows(result,now+30000)?.moderation).toBeNull();
 });
});
