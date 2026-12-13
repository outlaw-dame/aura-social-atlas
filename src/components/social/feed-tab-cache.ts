import type { QueryClient, InfiniteData } from '@tanstack/react-query';
import type { FedizenHome } from '@/lib/fedizen.functions';
import type { NativeBonfireSnapshot } from '@/lib/bonfire-private.functions';
import type { RecentArticlesResult, getFedizenPublic, getRecentArticles } from '@/lib/bonfire.functions';
import type { FedizenPost } from '@/lib/fedizen-feed';
import { mergeNativeBonfirePages, selectBonfireHome } from '@/lib/bonfire-native-presentation';
import { circleFeed, newestOf } from '@/lib/feed-types';
type Page={posts:FedizenPost[];error?:unknown;kept?:true};
/** Cache observation only: no query observer, fetch, stale-time override,
 * persistence or positive authorization. Badges are advisory, not a source
 * of feed bodies. The actual view continues its own fresh provider read. */
export function feedTabNewestSnapshot(qc:QueryClient,owner:string|undefined,circles:readonly string[],nativeFollowing:boolean):string{
  if(!owner)return '{}';
  const home=qc.getQueryData<FedizenHome>(['fedizen-home',owner]);
  const native=qc.getQueryData<InfiniteData<NativeBonfireSnapshot>>(['bonfire-native-home',owner]);
  const following=home?.connected&&!home.error?(nativeFollowing?selectBonfireHome(home,mergeNativeBonfirePages(home,native?.pages)).posts:home.posts):undefined;
  const posts=(key:readonly unknown[])=>{const page=qc.getQueryData<Page>(key);return page&&!page.error&&!page.kept?page.posts:undefined;};
  const articles=qc.getQueryData<Awaited<ReturnType<typeof getRecentArticles>>>(['bonfire-articles']);
  const paged=qc.getQueryData<InfiniteData<RecentArticlesResult>>(['bonfire-articles','feed'])?.pages[0];
  const publicLocal=qc.getQueryData<Awaited<ReturnType<typeof getFedizenPublic>>>(['fedizen-public']);
  const newest:Record<string,string|undefined>={
    following:newestOf(following),
    foryou:newestOf(posts(['fedizen-foryou',owner])),
    articles:newestOf(paged&&!paged.error?paged.articles:articles?.articles),
    local:newestOf(posts(['fedizen-local',owner])??publicLocal?.posts),
  };
  for(const id of circles.slice(0,12))newest[circleFeed(id)]=newestOf(posts(['fedizen-circle-feed',owner,id]));
  return JSON.stringify(newest);
}

/** Subscribe only to cache events that can affect the advisory snapshot. */
export function isFeedTabQuery(key:readonly unknown[],owner:string|undefined,circles:readonly string[]):boolean{
  if(!owner)return false;
  if(key[0]==='bonfire-articles')return key.length===1||(key.length===2&&key[1]==='feed');
  if(key[0]==='fedizen-public')return key.length===1;
  if(key[1]!==owner)return false;
  if(key[0]==='fedizen-circle-feed')return key.length===3&&typeof key[2]==='string'&&circles.includes(key[2]);
  return key.length===2&&['fedizen-home','bonfire-native-home','fedizen-foryou','fedizen-local'].includes(String(key[0]));
}
