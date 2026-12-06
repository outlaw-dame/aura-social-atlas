import {describe,expect,test} from 'bun:test';
import {selectIngestionCandidates,matchesCurrentDiscoverySelection,approvedDiscoverySelection} from '../src/lib/ingestion-selection.server';
import {canonicalDiscoverySelection,discoverySelectionKey,discoverySelectionRelay} from '../src/lib/ingestion-discovery-selection';
const relay='https://relay.fedi.buzz/tag/gardening';
const row={objectId:'https://example.org/1',actorId:'https://example.org/users/a',handle:'a@example.org',statusId:'one',observedAt:'2026-12-04T00:00:00Z'};
const cursor={seenAt:'2026-12-04T00:00:00.123456Z',key:'a'.repeat(64)};
describe('indexed discovery selection',()=>{
  test('exact approved relay and at most two pages, preserves cursor precision',async()=>{
    const calls:unknown[]=[];
    const deps={enabled:()=>true,snapshot:async()=>{throw Error('unexpected fallback')},index:async(_c:string,s:unknown)=>{
      calls.push(s);return {candidates:[row],limited:true,next:cursor};
    }};
    const result=await selectIngestionCandidates('config',new Set([relay]),{kind:'tag',tag:'Gardening'},deps);
    expect(result).toEqual({candidates:[row],limited:true});
    expect(calls).toEqual([{relay,limit:40},{relay,limit:40,before:cursor}]);
    expect(await selectIngestionCandidates('config',new Set(),{kind:'tag',tag:'gardening'},deps)).toEqual({candidates:[],limited:true});
    expect(calls).toHaveLength(2);
  });
  test('no fallback after index refusal and no topic membership guessed',async()=>{
    const deps={enabled:()=>true,index:async()=>null,snapshot:async()=>{throw Error('unexpected fallback')}};
    expect(await selectIngestionCandidates('config',new Set(),{kind:'recent'},deps)).toBeNull();
    expect(await selectIngestionCandidates('config',new Set([relay]),{kind:'tag',tag:'gardening'},{...deps,enabled:()=>false})).toBeNull();
  });
  test('strict canonical selection and configured source admission',()=>{
    const tag=canonicalDiscoverySelection({kind:'tag',tag:'gardening'})!;
    expect(discoverySelectionKey(tag)).toBe('tag:gardening');expect(discoverySelectionRelay(tag)).toBe(relay);
    expect(approvedDiscoverySelection(tag,new Set([relay]))).toBe(true);expect(approvedDiscoverySelection(tag,new Set())).toBe(false);
    for(const value of [{kind:'tag',tag:'#gardening'},{kind:'tag',tag:'Gardening'},{kind:'tag',tag:'gardening',keys:[]},{kind:'instance',host:'https://example.org'},{kind:'instance',host:'example.org:443'},{kind:'instance',host:'EXAMPLE.org'},{kind:'instance',host:'localhost'},{kind:'recent',cursor:'x'}])expect(canonicalDiscoverySelection(value)).toBeNull();
  });
  test('current exact native tag and origin are required',()=>{
    expect(matchesCurrentDiscoverySelection({tags:[{name:'Gardening'}]},{kind:'tag',tag:'gardening'})).toBe(true);
    expect(matchesCurrentDiscoverySelection({tags:[{name:'gardeningtips'}]},{kind:'tag',tag:'gardening'})).toBe(false);
    expect(matchesCurrentDiscoverySelection({uri:'https://example.org/1'},{kind:'instance',host:'example.org'})).toBe(true);
    expect(matchesCurrentDiscoverySelection({uri:'https://example.org.evil.test/1'},{kind:'instance',host:'example.org'})).toBe(false);
  });
});
