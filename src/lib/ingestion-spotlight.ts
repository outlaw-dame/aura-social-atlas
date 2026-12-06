import { fromStatuses } from './fedizen-feed';
import { fromFederatedLinkCards, fromFederatedVideos, type SpotlightItem } from './spotlight';
import type { FilterablePost } from './content-filter';

export type IngestionSpotlightEntry = { item: SpotlightItem; subject: FilterablePost; identityHash?:string };
/** Receipt is withdrawal-only metadata, not a bearer or permission to display
 * a post. Device policy must still clear each entry before local persistence. */
export type IngestionJournalReceipt={scope:string;revision:string;expiresAt:number;receipt:string};
export type IngestionSpotlightResult = { items: IngestionSpotlightEntry[]; moderation: true | null; sourceUnavailable?: boolean; coverageLimited?: boolean; sync?:IngestionJournalReceipt };

/** One original contributor per card until every source passes the device
 * filter engine. Never merge a blocked source's text into a safe card. */
export function ingestionSpotlightEntries(rows: Record<string,unknown>[]): IngestionSpotlightEntry[] {
  const out:IngestionSpotlightEntry[]=[];
  for(const row of rows.slice(0,3)){
    const post=fromStatuses([row] as never)[0];
    if(!post || !post.statusId || !post.authorId || post.visibility!=='public')continue;
    for(const item of [...fromFederatedLinkCards([row]),...fromFederatedVideos([row])]){
      const subject:FilterablePost={
        id:'ingestion-source:'+post.statusId+':'+item.kind,
        statusId:post.statusId, paragraphs:post.paragraphs,
        cw:post.cw,longform:post.longform,tags:post.tags,alt:post.alt,
        linkTitle:post.linkTitle,linkDescription:post.linkDescription,poll:post.poll,
        quote:post.quote,authorId:post.authorId,visibility:'public',
      };
      out.push({item,subject});
    }
  }
  return out;
}

/** Stable owner-specific rotation for the bounded optional source. No global
 * personalized cursor or persistent per-owner state. Every interval moves
 * the three-item window; a rejected candidate cannot monopolize the front. */
export function ingestionRotationHash(owner:string):number{
  let hash=0;for(const ch of owner)hash=(Math.imul(hash,31)+ch.charCodeAt(0))>>>0;return hash;
}
export function rotateIngestionHints<T>(hints:readonly T[], owner:string, now:number):T[]{
  if(!hints.length)return [];
  const start=(ingestionRotationHash(owner)+Math.floor(now/120_000)*3)%hints.length;
  return [...hints.slice(start),...hints.slice(0,start)];
}
