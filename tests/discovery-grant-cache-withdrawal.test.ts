import { describe, expect, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { withdrawDiscoveryGrant } from '../src/components/social/originRepliesCache';

describe('Fedizen grant withdrawal clears discovery without relying on stream delivery',()=>{
  test('all owner target queries and future viewer subqueries are withdrawn, no other owner affected',async()=>{
    const qc=new QueryClient();
    qc.setQueryData(['spotlight-viewer','a'],{items:['old'],moderation:{old:true}});
    qc.setQueryData(['spotlight-viewer','a','ingestion'],{items:['old-ingested']});
    qc.setQueryData(['relay-action-target','a','uri'],{post:{id:'old'}});
    qc.setQueryData(['fedizen-hidden-accounts','a'],{state:'ready',accounts:[]});
    qc.setQueryData(['spotlight-viewer','b'],{items:['other']});
    qc.setQueryData(['relay-action-target','b','uri'],{post:{id:'other'}});
    try {
      await withdrawDiscoveryGrant(qc,'a');
      expect(qc.getQueryData(['spotlight-viewer','a'])).toEqual({items:[],moderation:null});
      expect(qc.getQueryData(['spotlight-viewer','a','ingestion'])).toEqual({items:[],moderation:null});
      expect(qc.getQueryData(['relay-action-target','a','uri'])).toEqual({post:null,error:'not-connected'});
      expect(qc.getQueryData(['fedizen-hidden-accounts','a'])).toEqual({state:'not-connected'});
      expect(qc.getQueryData(['spotlight-viewer','b'])).toEqual({items:['other']});
      expect(qc.getQueryData(['relay-action-target','b','uri'])).toEqual({post:{id:'other'}});
    } finally {qc.clear();}
  });
  test('in-flight response cannot refill withdrawn target even if transport ignores cancellation',async()=>{
    const qc=new QueryClient();
    const key=['relay-action-target','a','uri'];
    let release!:(v:unknown)=>void;
    const old=new Promise(r=>{release=r});
    const work=qc.fetchQuery({queryKey:key,queryFn:()=>old,retry:false}).catch(()=>null);
    try{
      await withdrawDiscoveryGrant(qc,'a');
      release({post:{id:'late'}});
      await work;
      expect(qc.getQueryData(key)).toEqual({post:null,error:'not-connected'});
    }finally{qc.clear();}
  });
});
