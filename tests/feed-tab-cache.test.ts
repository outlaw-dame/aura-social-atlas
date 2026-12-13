import {expect,test} from 'bun:test';
import {QueryClient} from '@tanstack/react-query';
import {feedTabNewestSnapshot} from '../src/components/social/feed-tab-cache';
import {circleFeed} from '../src/lib/feed-types';
const date='2026-12-12T12:00:00Z',older='2026-12-11T12:00:00Z';
test('feed badge snapshots do not create queries or dispatch work, and isolate owner cache keys',async()=>{
  let requests=0;const qc=new QueryClient({defaultOptions:{queries:{queryFn:async()=>{requests++;return {};}}}});
  try{
    expect(feedTabNewestSnapshot(qc,'one',['circle'],false)).toBe('{}');
    expect(qc.getQueryCache().getAll()).toHaveLength(0);
    qc.setQueryData(['fedizen-home','one'],{connected:true,posts:[{createdAt:date}],notices:[]});
    qc.setQueryData(['fedizen-foryou','two'],{posts:[{createdAt:date}]});
    qc.setQueryData(['fedizen-circle-feed','one','circle'],{posts:[{createdAt:older}]});
    qc.setQueryData(['fedizen-local','one'],{posts:[{createdAt:date}],kept:true});
    const state=JSON.parse(feedTabNewestSnapshot(qc,'one',['circle'],false));
    expect(state.following).toBe(date);expect(state.foryou).toBeUndefined();expect(state.local).toBeUndefined();
    expect(state[circleFeed('circle')]).toBe(older);
    expect(feedTabNewestSnapshot(qc,undefined,['circle'],false)).toBe('{}');
    expect(requests).toBe(0);expect(qc.getQueryCache().getAll().every(q=>q.getObserversCount()===0)).toBe(true);
  }finally{qc.clear();}
});
