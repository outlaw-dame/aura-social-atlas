import {describe,expect,test} from 'bun:test';
import {finalizeFollowedAppend} from '../src/lib/ingestion-followed-append.server';
import {mintFollowedOwnerJournalReceipt,verifyOwnerJournalReceipt} from '../src/lib/ingestion-owner-journal.server';
import type {FollowedAppendResponse} from '../src/lib/ingestion-journal-batch';
import type {IngestionSpotlightResult} from '../src/lib/ingestion-spotlight';
const now=1800000000000,h=(c:string)=>c.repeat(64),key=new Uint8Array(32).fill(8),scope=h('a'),oldRevision=h('b'),revision=h('c');
const proof=(ids:string[],rev:string,expiry:number,slot=2)=>mintFollowedOwnerJournalReceipt(key,scope,rev,ids.map(identity=>({identity,continuity:h('e'),sourceSlot:slot})),expiry,now)!;
const priorReceipt=proof([h('d'),h('f')],oldRevision,now+40000),old=verifyOwnerJournalReceipt(key,priorReceipt,now);
if(!old||old.v!==3)throw Error('invalid fixture');
const prior={key,receipt:priorReceipt,proof:old};
const entry=(identity:string):IngestionSpotlightResult['items'][number]=>({item:{id:'new',source:'Bonfire',title:'Story',description:'Story',url:'https://example.org/story',provider:'example.org'},subject:{id:'new',paragraphs:['Story']},identityHash:identity});
const addition:IngestionSpotlightResult={items:[entry(h('1'))],moderation:true,coverageLimited:true,sync:{scope,revision,expiresAt:now+90000,receipt:proof([h('1')],revision,now+90000)}};
const valid:Extract<FollowedAppendResponse,{state:'append'}>={state:'append',revision,withdrawal:{state:'delta',previous:oldRevision,revision,withdraw:[h('d')],needsRead:true,receipt:proof([h('f')],revision,now+40000)},addition};
describe('atomic append postflight',()=>{
 test('preserves separate signed expiry and exact survivor continuity',()=>{
   expect(finalizeFollowedAppend(prior,valid,now)).toEqual(valid);
   expect(finalizeFollowedAppend(prior,valid,now+40000)).toEqual({state:'reset'});
 });
 test('rejects mismatched revision, lifetime extension, withdrawn or foreign identity and missing proof',()=>{
   const bad:FollowedAppendResponse[]=[
     {...valid,revision:h('9')},
     {...valid,withdrawal:{...valid.withdrawal,receipt:proof([h('f')],revision,now+50000)}},
     {...valid,withdrawal:{...valid.withdrawal,receipt:proof([h('f')],revision,now+40000,3)}},
     {...valid,withdrawal:{...valid.withdrawal,withdraw:[h('9')]}},
     {...valid,withdrawal:{...valid.withdrawal,withdraw:[]}},
     {...valid,addition:{...addition,sync:undefined}},
     {...valid,addition:{...addition,items:[entry(h('d'))],sync:{...addition.sync!,receipt:proof([h('d')],revision,now+90000)}}},
     {...valid,addition:{...addition,items:[entry(h('1'))],sync:{...addition.sync!,receipt:proof([h('1')],revision,now+90000,3)}}},
   ];
   for(const result of bad)expect(finalizeFollowedAppend(prior,result,now)).toEqual({state:'reset'});
 });
});
