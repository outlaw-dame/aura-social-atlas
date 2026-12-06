import {describe,expect,test} from 'bun:test';
import {indexedIdentity,validIndexedKeys,validMembershipSelector,validateIndexedMembership,projectIndexedWithdrawals} from '../src/lib/ingestion-index-membership.server';
const h=(n:string)=>n.repeat(64),now=100000;
const candidate=(n:number)=>({objectId:'https://example.org/posts/'+n,actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'id'+n,observedAt:'2026-12-04T00:00:00Z'});
const member=(n:number,continuity:string)=>({identity:indexedIdentity(candidate(n).objectId),continuity,candidate:candidate(n)});
const a=member(1,h('a')),b=member(2,h('b')),keys=[a.identity,b.identity],proof=[{identity:a.identity,continuity:a.continuity},{identity:b.identity,continuity:b.continuity}];
const evidence=(revision=h('c'),members=[a,b])=>({revision,expiresAt:now+100000,members});
describe('targeted ingestion index membership',()=>{
 test('strict bounded selector and identity grammar',()=>{
   expect(validIndexedKeys(keys)).toBe(true);for(const bad of [[],[a.identity,a.identity],['x'],[...keys,h('1'),h('2')]])expect(validIndexedKeys(bad)).toBe(false);
   for(const good of [{},{relay:'https://relay.fedi.buzz/tag/technology'},{relay:'https://relay.fedi.buzz/instance/example.org'},{origin:'example.org'}])expect(validMembershipSelector(good)).toBe(true);
   for(const bad of [{relay:'https://evil.org/tag/a'},{origin:'example.org',relay:'https://relay.fedi.buzz/tag/a'},{origin:'EXAMPLE.org'},{origin:'localhost'},{extra:'x'}])expect(validMembershipSelector(bad)).toBe(false);
 });
 test('rejects foreign hashes, duplicate rows, malformed continuity, swapped candidates or expired head',()=>{
   expect(validateIndexedMembership(evidence(),keys,now)).toEqual(evidence());
   for(const raw of [evidence(h('c'),[a,a]),evidence(h('c'),[member(3,h('d'))]),evidence(h('c'),[{...a,continuity:'bad'}]),evidence(h('c'),[{...a,candidate:b.candidate}]),{...evidence(),expiresAt:now},{...evidence(),extra:true}])expect(validateIndexedMembership(raw,keys,now)).toBeNull();
 });
 test('withdraw only known identities; no restoration after eviction and reinsertion',()=>{
   expect(projectIndexedWithdrawals(h('c'),proof,evidence(),now)).toEqual({state:'current',revision:h('c')});
   const projected=projectIndexedWithdrawals(h('c'),proof,evidence(h('d'),[{...a,continuity:h('9')},b]),now);
   expect(projected).toEqual({state:'delta',previous:h('c'),revision:h('d'),withdraw:[a.identity],survivors:[proof[1]],needsRead:true});
   expect(projectIndexedWithdrawals(h('c'),proof,evidence(h('c'),[b]),now)).toEqual({state:'reset'});
   expect(projectIndexedWithdrawals(h('c'),proof,null,now)).toEqual({state:'reset'});
   expect(projectIndexedWithdrawals(h('c'),[],evidence(),now)).toEqual({state:'reset'});
   expect(projectIndexedWithdrawals(h('c'),[null] as never,evidence(),now)).toEqual({state:'reset'});
   expect(projectIndexedWithdrawals(h('c'),[{...proof[0],extra:true}] as never,evidence(),now)).toEqual({state:'reset'});
   expect(projectIndexedWithdrawals(h('c'),proof,evidence(h('d'),[member(3,h('a'))]),now)).toEqual({state:'reset'});
 });
});
