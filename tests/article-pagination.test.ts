import {expect,test} from 'bun:test';
import {QueryClient,InfiniteQueryObserver} from '@tanstack/react-query';
import {checkedArticlePage,nextArticleCursor,articleCursorRepeated} from '../src/lib/article-pagination';
test('failed continuation preserves first page and retries exact cursor instead of restarting feed',async()=>{
 const qc=new QueryClient({defaultOptions:{queries:{retry:false}}});
 let failed=true;const calls:(string|undefined)[]=[];
 const observer=new InfiniteQueryObserver(qc,{queryKey:['articles'],initialPageParam:undefined as string|undefined,
 queryFn:async({pageParam})=>{calls.push(pageParam);return checkedArticlePage(pageParam===undefined?{articles:['first'],next:'c'}:failed?{articles:[],error:'unavailable'}:{articles:['second']});},
 getNextPageParam:(last,_pages,_param,params)=>nextArticleCursor(last,params)});
 const off=observer.subscribe(()=>{});
 try{
 await observer.refetch({cancelRefetch:false});
 await observer.fetchNextPage({cancelRefetch:false});
 expect(observer.getCurrentResult().isFetchNextPageError).toBe(true);
 expect(observer.getCurrentResult().data?.pages.map(p=>p.articles)).toEqual([['first']]);
 expect(observer.getCurrentResult().hasNextPage).toBe(true);
 failed=false;await observer.fetchNextPage({cancelRefetch:false});
 expect(calls).toEqual([undefined,'c','c']);
 expect(observer.getCurrentResult().data?.pages.map(p=>p.articles)).toEqual([['first'],['second']]);
 }finally{off();qc.clear();}
});
test('cursor cycles terminate with a distinct partial coverage state',()=>{
 expect(nextArticleCursor({next:'a'},[undefined])).toBe('a');
 expect(nextArticleCursor({next:'a'},[undefined,'a','b'])).toBeUndefined();
 expect(articleCursorRepeated({next:'a'},[undefined,'a','b'])).toBe(true);
 expect(articleCursorRepeated({},[undefined,'a'])).toBe(false);
 expect(()=>checkedArticlePage({error:'unavailable'})).toThrow();
});
