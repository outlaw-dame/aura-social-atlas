import {SpotlightLocalSearch} from '@/components/social/SpotlightLocalSearch';
import { Block, BlockFooter, BlockTitle, Icon, Link, List, ListItem } from 'framework7-react';
import type { SpotlightItem } from '@/lib/spotlight';
import { useCuratedSpotlight } from '@/components/social/useCuratedSpotlight';
import {SpotlightSourceControl,useSpotlightSource} from '@/components/social/SpotlightSourceControl';
import { spotlightPresentation } from '@/lib/semantic/spotlight-order';
import type { PostArticle } from '@/lib/fedizen-feed';
import { NetworkBadge } from '@/lib/networks';
import { VOICE_CATEGORIES } from '@/lib/voices';
import { VOICE_BLURB, useVoicesToKnow } from '@/components/social/VoicesToKnow';
import { VoiceCopy } from '@/components/social/VoiceCopy';
import { VoiceAvatar } from '@/components/social/VoiceAvatar';
import { ArticleCard } from './ArticleAuthors';

/** A Spotlight story as a post's link preview, so the phone draws it with the same card (and its verified creators). */
const asArticle = (it: SpotlightItem): PostArticle => ({
  url: it.url, title: it.title, provider: it.provider, description: it.description, image: it.image,
  byline: it.author, authorUrl: it.authorUrl, authors: it.authorAccounts?.length ? it.authorAccounts : it.authorAccount ? [it.authorAccount] : [],
});

function Source({ it }: { it: SpotlightItem }) {
  const reason = it.reason === 'trending' ? 'Trending' : 'Recent';
  const kind = it.kind === 'podcast' ? 'Podcast' : it.kind === 'video' ? 'Video' : it.kind === 'article' ? 'Article' : 'Link';
  return <span className="atlas-spot-meta">{it.source === 'Mastodon' ? <NetworkBadge network="Mastodon" /> : <b>Fedizen</b>} · {reason} {kind} · {it.provider}</span>;
}

/**
 * Phone: Spotlight, as on desktop's Discover — verified content types from public links
 * and activities known to the signed-in Bonfire instance, featured stories with pictures to swipe through, then the rest as rows. Stories open on
 * their site; verified creators open in Atlas.
 */
export function MobileSpotlight({visible=true}:{visible?:boolean}={}) {
  const source=useSpotlightSource();
  const { items, loading: isLoading, unavailable, checking, screeningUnavailable,order,setOrder,coverageLimited,sourcesUnavailable,refresh,retryModeration } = useCuratedSpotlight(source.selection,{surface:'spotlight-mobile',visible});
  return <>
    <BlockTitle><span className="atlas-blocktitle-icon"><Icon ios="f7:flame" md="material:local_fire_department" /> Spotlight</span></BlockTitle>
    <BlockFooter><label>Story order <select value={order} onChange={e=>setOrder(e.target.value as typeof order)}><option value="default">Default</option><option value="recent">Recent first</option><option value="diverse">More variety</option></select></label></BlockFooter>
    {source.enabled&&<Block><SpotlightSourceControl source={source}/></Block>}
    {isLoading ? <Block strong inset>Finding public stories and verifying your moderation settings…</Block>
      : unavailable ? <Block strong inset>Spotlight is paused until your account's moderation settings are available. <Link onClick={retryModeration}>Retry moderation</Link></Block>
      : screeningUnavailable ? <Block strong inset>Spotlight cannot verify all of your keyword or semantic filters right now. Your preferences remain enforced; check Settings → Intelligence and Moderation.</Block>
      : checking ? <Block strong inset>Checking eligible stories against your keyword and semantic preferences…</Block>
      : !items.length ? <Block strong inset>{sourcesUnavailable?'Some story sources are temporarily unavailable.':source.selection.kind==='followed'&&coverageLimited?'No eligible stories in your followed sources’ current coverage. More sources may be sampled later.':source.selection.kind!=='recent'&&coverageLimited?'No eligible stories in this selected source’s current coverage. It may not be available yet.':'No eligible public stories were found in the available sources after applying your settings.'} <Link onClick={refresh}>Try again</Link></Block>
      : <SpotlightLocalSearch items={items} scope={source.sessionKey+':'+JSON.stringify(source.selection)}>{(matches,searching)=>{
        const presentationOrder=searching?'recent':order;
        const { featured, rest } = spotlightPresentation(matches,presentationOrder);
        return <>
        {featured.length > 0 && <div className="atlas-spot-rail" role="region" aria-roledescription="carousel" aria-label="Featured stories">
          {featured.map((it, i) => <div key={it.id} className="atlas-spot-slide" aria-roledescription="slide" aria-label={`${i + 1} of ${featured.length}`}>
            <Source it={it} />
            <ArticleCard article={asArticle(it)} />
          </div>)}
        </div>}
        {/* Explicit ordering keeps the ranked sequence and the same verified
            creator controls as the featured rail. No nested external links. */}
        {presentationOrder !== 'default' && rest.length > 0 && <Block strong inset>
          {rest.map(it => <article key={it.id} className="atlas-spot-ranked-story">
            <Source it={it} />
            <ArticleCard article={asArticle(it)} />
          </article>)}
        </Block>}
        {presentationOrder === 'default' && rest.length > 0 && <List strong inset dividers mediaList className="atlas-spot-list">
          {rest.map(it => <ListItem key={it.id} link={it.url} external target="_blank" title={it.title} text={it.description}>
            <span slot="subtitle"><Source it={it} /></span>
            {it.image && <img slot="media" className="atlas-spot-thumb" src={it.image} alt="" width={64} height={64} loading="lazy" referrerPolicy="no-referrer" />}
          </ListItem>)}
        </List>}

      </>;
      }}</SpotlightLocalSearch>}
  </>;
}

/**
 * Phone: Voices to know, as on desktop's Discover — real open-web voices (most-followed accounts from FediDB, writers,
 * Castopod podcasts, PeerTube channels), six at a time, rotating; each opens its profile in Atlas.
 */
export function MobileVoicesToKnow() {
  const v = useVoicesToKnow();
  return <>
    <BlockTitle><span className="atlas-blocktitle-icon"><Icon ios="f7:sparkles" md="material:auto_awesome" /> Voices to know</span></BlockTitle>
    <div className="atlas-notice-tabs" role="tablist" aria-label="Kinds of voices">
      {VOICE_CATEGORIES.map(c => <button key={c.id} type="button" role="tab" aria-selected={v.kind === c.id} className={v.kind === c.id ? 'is-on' : undefined} onClick={() => v.setKind(c.id)}>{c.label}</button>)}
    </div>
    <BlockFooter className="atlas-voices-blurb"><span>{VOICE_BLURB[v.kind]}</span>
      <Link onClick={v.next} aria-label="Show more voices"><Icon ios="f7:arrow_2_circlepath" md="material:refresh" /> {(v.page % v.pages) + 1}/{v.pages}</Link>
    </BlockFooter>
    {v.followStatus === 'checking' && <BlockFooter>Checking your Fedizen following list before recommending public creators…</BlockFooter>}
    {v.followStatus === 'unavailable' && <BlockFooter>
      Your complete following list is unavailable. Suggestions are paused to avoid showing accounts you already follow.
      <button type="button" className="underline" onClick={v.retryFollows}>Retry</button>
    </BlockFooter>}
    {v.moderationStatus === 'checking' && <BlockFooter>Checking who you block and mute before suggesting creators…</BlockFooter>}
    {v.moderationStatus === 'unavailable' && <BlockFooter>
      Atlas couldn’t verify your complete moderation policy, so suggestions are paused.
      <button type="button" className="underline" onClick={v.retryModeration}>Retry</button>
    </BlockFooter>}
    {v.activityChecking && !v.voices.length && v.followStatus !== 'unavailable' && <BlockFooter>Checking creators’ public posts from the last 45 days…</BlockFooter>}
    {!v.activityChecking && !v.voices.length && v.moderationStatus === 'ready' && (v.followStatus === 'public' || v.followStatus === 'verified') && <BlockFooter>No recently active public creators could be verified from these sources.</BlockFooter>}
    <List strong inset dividers mediaList>
      {v.voices.map(x => <ListItem key={x.id} link="#" onClick={() => v.open(x)} title={x.name} subtitle={x.handle}
>
        <VoiceAvatar voice={x} phone slot="media" />
        <div slot="text">
          <VoiceCopy voice={x} service={v.translation} phone />
          {!x.inAtlas && <span className="atlas-voice-meta">Opens their site</span>}
        </div>
      </ListItem>)}
    </List>
    {v.fedidbDown && <BlockFooter>FediDB couldn’t be reached; try again later.</BlockFooter>}
  </>;
}
