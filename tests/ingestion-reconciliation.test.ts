import {describe,expect,test} from 'bun:test';
import {QueryClient} from '@tanstack/react-query';
import {createIngestionReconciler} from '../src/components/social/ingestion-reconciliation';
import {IngestionRevisionReader} from '../src/lib/ingestion-live-revision.server';
const a='a'.repeat(64),b='b'.repeat(64);
describe('ingestion reconciliation',()=>{
  test('one in-flight shared revision read; errors and malformed values are unavailable',async()=>{
    let calls=0,release!:(v:unknown)=>void;
    const reader=new IngestionRevisionReader(()=>{calls++;return new Promise(r=>{release=r;});});
    const x=reader.run(),y=reader.run();expect(x).toBe(y);
    await Promise.resolve();expect(calls).toBe(1);release(a);
    expect(await x).toBe(a);
    const z=reader.run();await Promise.resolve();release({revision:a});expect(await z).toBeNull();
    expect(await new IngestionRevisionReader(async()=>{throw Error('offline')}).run()).toBeNull();
  });
  test('replayed hint marks only existing owner cache stale; expiry withdraws and cannot refill',async()=>{
    const qc=new QueryClient();
    const key=['spotlight-viewer','owner-a','ingestion'],other=['spotlight-viewer','owner-b','ingestion'],base=['spotlight-viewer','owner-a'];
    const original={items:['old'],moderation:true};
    qc.setQueryData(key,original);qc.setQueryData(other,original);qc.setQueryData(base,original);
    const reconcile=createIngestionReconciler(qc,'owner-a');
    try{
      await reconcile.receive(a);expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
      expect(qc.getQueryState(base)?.isInvalidated).toBe(false);
      qc.setQueryData(key,original);await reconcile.receive(a);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      let release!:(v:unknown)=>void;
      const pending=qc.fetchQuery({queryKey:key,queryFn:()=>new Promise(r=>{release=r})}).catch(()=>null);
      await reconcile.receive(null);release(original);await pending;
      expect(qc.getQueryData(key)).toEqual({items:[],moderation:null});
      expect(qc.getQueryData(other)).toEqual(original);
      reconcile.stop();await reconcile.receive(b);
      expect(qc.getQueryData(key)).toEqual({items:[],moderation:null});
    }finally{qc.clear();}
  });
  test('a newer revision cannot undo pending withdrawal of expired data',async()=>{
    const qc=new QueryClient();
    const key=['spotlight-viewer','owner-a','ingestion'];
    qc.setQueryData(key,{items:['expired'],moderation:true});
    const cancel=qc.cancelQueries.bind(qc);
    let release!:()=>void;
    qc.cancelQueries=async(...args)=>{await new Promise<void>(r=>{release=r});await cancel(...args);};
    const reconcile=createIngestionReconciler(qc,'owner-a');
    try{
      const withdrawing=reconcile.receive(null);
      await reconcile.receive(a);
      release();await withdrawing;
      expect(qc.getQueryData(key)).toEqual({items:[],moderation:null});
    }finally{qc.clear();}
  });
  test('selected positive hints rearm owner disk expiry without creating or fetching Recent',async()=>{
    const qc=new QueryClient(),clears:string[]=[];
    const reconcile=createIngestionReconciler(qc,'owner-a',Date.now,{current:()=>true,read:async()=>{throw Error('unexpected journal')},storage:{read:async()=>{throw Error('unexpected read')},commit:async()=>false,withdraw:async()=>false,clear:async uid=>{clears.push(uid);}}});
    try{
      await reconcile.receive(null);await reconcile.receive(null);expect(clears).toEqual(['owner-a']);
      await reconcile.noteSelectedRevision(a);await reconcile.receive(null);expect(clears).toEqual(['owner-a','owner-a']);
      await reconcile.noteSelectedRevision('bad');await reconcile.receive(null);expect(clears).toHaveLength(2);
      expect(qc.getQueryCache().getAll()).toHaveLength(0);
    }finally{reconcile.stop();qc.clear();}
  });
  test('no new query or provider request for unseen owners or malformed events',async()=>{
    const qc=new QueryClient();
    const reconcile=createIngestionReconciler(qc,'owner-a');
    try{await reconcile.receive(a);await reconcile.receive(null);await reconcile.receive({revision:b});expect(qc.getQueryCache().getAll()).toHaveLength(0);}
    finally{qc.clear();}
  });
});
