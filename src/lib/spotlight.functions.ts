import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import { assertFedizenSessionIntent } from './fedizen-feed';
import { compileDiscoveryModeration, hiddenAccountsOf, verifiedBonfireArticleSource, type SpotlightModeration } from './spotlight-curation';
import {
  bonfireAuthor, combineSpotlight, fromMastodonLinks, type SpotlightItem,
} from './spotlight';
import { collectPublicSpotlightCandidates } from './spotlight-personal.server';
import type { IngestionSpotlightResult } from './ingestion-spotlight';
import type { OwnerJournalResponse } from './ingestion-owner-journal.server';
import {discoverySelectionRelay} from './ingestion-discovery-selection';
import {ingestionFeedIntentSchema,ingestionJournalIntentSchema,ingestionJournalBatchIntentSchema,ingestionFollowedAppendIntentSchema} from './ingestion-feed-intent';

/** Bonfire's public, verified RECENT Article projection. It does not await
 * trends, which can be slow or empty. No individual OAuth grant is used. */
export const getSpotlight = createServerFn({ method: 'GET' }).handler(async (): Promise<{ items: SpotlightItem[]; bonfireCount: number; sourceUnavailable: boolean }> => {
  const { articles, error } = await import('./bonfire.server').then(m => m.fetchRecentArticles());
  // The public GraphQL projection already supplies up to 20 recent articles.
  // Filter by owner policy AFTER sampling: the first few may all be remote
  // and ineligible while a local, eligible author appears farther down.
  const recent: SpotlightItem[] = articles.slice(0, 20).map(a => {
    const account = bonfireAuthor(a);
    const provider = (() => { try { return new URL(a.url).hostname || 'fedizen.net'; } catch { return 'fedizen.net'; } })();
    // Keep explicit actor-origin proof even for federated authors. Today
    // remote cards remain withheld until the owner's domain-block policy is
    // complete, but future authorization must not require rewriting cards.
    const provenance = verifiedBonfireArticleSource(a, account);
    return {
      id: `a:${a.id}`, source: 'Bonfire', title: a.title, description: a.summary,
      url: a.url, image: a.image, provider, author: a.author,
      authorUrl: a.authorUrl, published: a.date,
      authorAccount: account, authorAccounts: account ? [account] : undefined,
      kind: 'article', reason: 'recent', observedBy: 'fedizen.net',
      ...provenance,
      filterText: a.paragraphs.slice(0, 4).join(' ').slice(0, 1800),
    };
  });
  return { items: recent, bonfireCount: recent.length, sourceUnavailable: !!error };
});

/** Independent public trend lookup: a stalled or empty trend provider must
 * not delay Bonfire's verified recent articles. No viewer credentials here;
 * personalized filtering happens before either result is rendered. */
export const getSpotlightTrends = createServerFn({ method: 'GET' }).handler(async (): Promise<{ items: SpotlightItem[] }> => {
  const { readFedizenPublicSpotlight } = await import('./spotlight-federated.server');
  const trendPayload = await readFedizenPublicSpotlight('trends');
  const links = fromMastodonLinks(trendPayload as never, { source: 'Bonfire', observedBy: 'fedizen.net' });

  // Confirm podcast/video types and publisher identity against the article's
  // ActivityPub object, using Atlas's guarded bounded resolution.
  const urls = [...new Set(links.map(it => it.url))].slice(0, 12);
  if (urls.length) {
    const { resolveAuthorsFor, mediaFor } = await import('./article-author.server');
    const found = await resolveAuthorsFor(urls, 3000).catch(() => new Map());
    for (const it of links) {
      const authors = !it.authorAccount ? found.get(it.url) : undefined;
      if (authors?.length) { it.authorAccounts = authors; it.authorAccount = authors[0]; }
      const media = mediaFor(it.url);
      if (media?.episode) it.kind = 'podcast';
      else if (media?.video) it.kind = 'video';
    }
  }
  return { items: links };
});

export type HiddenAccounts =
  | { state: 'ready'; accounts: string[]; policy?: SpotlightModeration }
  | { state: 'not-connected' }
  | { state: 'unavailable' };

/**
 * Everyone you block or mute on Fedizen, as normalized accounts (user@host), for lists Atlas shows that Fedizen didn't
 * filter (Voices to know, articles, relay discovery). The COMPLETE lists, every page, read exactly as Spotlight reads
 * them and shared with it for 3 minutes (moderation-cache.server.ts): an incomplete read is `unavailable`, never a
 * shorter list, so callers fail closed. A block or mute made through Atlas forgets the cached copy at once.
 */
export const getHiddenAccounts = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator(data => z.object({ expectedAtlasUserId: z.string().uuid() }).strict().parse(data))
  .handler(async ({ data, context }): Promise<HiddenAccounts> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor } = await import('./fedizen.server');
    const connected = await tokenFor(context.userId);
    if (!connected) return { state: 'not-connected' };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead<HiddenAccounts>(context.userId, connected, async () => {
    const { readDiscoveryOwnerPolicy } = await import('./discovery-owner-policy.server');
    const snapshot = await readDiscoveryOwnerPolicy(context.userId, connected);
    if (!snapshot || !snapshot.isCurrent()) return { state: 'unavailable' };
    return { state: 'ready', accounts: hiddenAccountsOf(snapshot.policy), policy: snapshot.policy };
    });
    return authorized.ok ? authorized.value : { state: 'unavailable' };
  });

/** Fedizen's federated-public REST timeline currently returns 401 anonymously.
 * This is an OWNER-BOUND *read* using this Atlas user's separate delegated
 * Fedizen grant. Only actual PUBLIC posts are projected into Spotlight. This
 * query is never cached globally or passed through the public discovery gateway.
 */
export const getViewerSpotlight = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator(data => z.object({ expectedAtlasUserId: z.string().uuid() }).strict().parse(data))
  .handler(async ({ data, context }): Promise<{ items: SpotlightItem[]; moderation: SpotlightModeration | null; sourceUnavailable?: boolean; coverageLimited?: boolean }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const { tokenFor, fedizenGet } = await import('./fedizen.server');
    const connected = await tokenFor(context.userId);
    if (!connected) return { items: [], moderation: null };
    const { ownerPersonalRead } = await import('./owner-personal-read.server');
    const authorized = await ownerPersonalRead(context.userId, connected, async () => {
    const { readDiscoveryOwnerPolicy } = await import('./discovery-owner-policy.server');
    // Owner policy and both PUBLIC sources can load independently. Preserve
    // the existing authorization batch and recheck its policy after enrichment.
    const [snapshot, response, local] = await Promise.all([
      readDiscoveryOwnerPolicy(context.userId, connected),
      fedizenGet(connected.access_token, '/api/v1/timelines/public?limit=20'),
      fedizenGet(connected.access_token, '/api/v1/timelines/local?limit=20'),
    ]);
    if (!snapshot || !snapshot.isCurrent()) return { items: [], moderation: null };
    const moderation = snapshot.policy;
    if (response.status !== 200 && local.status !== 200) return { items: [], moderation, sourceUnavailable: true, coverageLimited: moderation.domainCoverage !== 'complete' };
    // Use the same bounded sampler for local and global sources. Local
    // provenance is especially important when domain policy is unavailable.
    const localSample = await collectPublicSpotlightCandidates(
      local, moderation, cursor => fedizenGet(connected.access_token,
        `/api/v1/timelines/local?limit=20&max_id=${encodeURIComponent(cursor)}`),
    );
    const localPosts = localSample.posts;
    const localLinked = localSample.linked;
    const localVideos = localSample.videos;
    const coverage = { sourceUnavailable: response.status !== 200 || local.status !== 200,
      coverageLimited: moderation.domainCoverage !== 'complete' };
    const { allowsItem } = compileDiscoveryModeration(moderation);
    const localEligible = [...localLinked, ...localVideos].some(allowsItem);
    // When a sparse first page has no candidate whose authors pass the viewer's
    // moderation snapshot, inspect at most one older PUBLIC page. Preserve the
    // transport's fixed-host, fixed-route, opaque-cursor bounds and 429 cooldown.
    const { posts: publicPosts, linked, videos } = await collectPublicSpotlightCandidates(
      response, moderation, async cursor => fedizenGet(
        connected.access_token, `/api/v1/timelines/public?limit=20&max_id=${encodeURIComponent(cursor)}`,
      ), localEligible,
    );

    // A podcast is accepted only after verified ActivityPub PodcastEpisode
    // parsing, NEVER because a status happened to mention the word podcast.
    const candidates = [...localPosts, ...publicPosts].flatMap(value => {
      const status = value as Record<string, unknown>;
      const card = status.card && typeof status.card === 'object'
        ? status.card as Record<string, unknown> : null;
      if (typeof status.content !== 'string' ||
        !/\b(podcast|episode)\b/i.test(status.content) || typeof card?.url !== 'string' ||
        !/^https:\/\//i.test(card.url) || card.url.length > 2048) return [];
      const author = status.account && typeof status.account === 'object'
        ? status.account as Record<string, unknown> : null;
      if (typeof author?.acct !== 'string' || !author.acct) return [];
      const actorUrl = typeof author.uri === 'string' ? author.uri :
        typeof author.url === 'string' ? author.url : undefined;
      if (!actorUrl) return [];
      return [{ url: card.url, source: { id: typeof author.id === 'string' ? author.id : undefined,
        handle: author.acct, actorUrl }, text: status.content.slice(0, 1400) }];
    }).slice(0, 4);
    if (!candidates.length) {
      if (!snapshot.isCurrent()) return { items: [], moderation: null };
      return {
      items: combineSpotlight(
        linked.filter(allowsItem),
        localLinked.filter(allowsItem),
        videos.filter(allowsItem),
        localVideos.filter(allowsItem),
      ), moderation, ...coverage,
      };
    }
    const { resolveAuthorsFor, mediaFor } = await import('./article-author.server');
    await resolveAuthorsFor(candidates.map(c => c.url), 2500).catch(() => new Map());
    const podcasts: SpotlightItem[] = [];
    for (const candidate of candidates) {
      const episode = mediaFor(candidate.url)?.episode;
      if (!episode) continue;
      podcasts.push({
        id: `p:${episode.url}`, source: 'Bonfire', url: episode.url,
        title: episode.title, description: '', image: episode.image,
        provider: new URL(episode.url).hostname, author: episode.podcast.name,
        authorUrl: episode.podcast.url, authorAccount: episode.podcast,
        authorAccounts: [episode.podcast], published: episode.published,
        kind: 'podcast', reason: 'recent', observedBy: 'fedizen.net',
        sourceAccounts: [candidate.source], sourceComplete: true, filterText: candidate.text,
      });
    }
    // Podcast author resolution is another asynchronous window for a block,
    // mute or account change. Recheck before exposing any recommendation.
    if (!snapshot.isCurrent()) return { items: [], moderation: null };
    return { items: combineSpotlight(
      linked.filter(allowsItem),
      localLinked.filter(allowsItem),
      podcasts.filter(allowsItem),
      videos.filter(allowsItem),
      localVideos.filter(allowsItem),
    ), moderation, ...coverage };
    });
    return authorized.ok ? authorized.value : { items: [], moderation: null };
  });


/** Supplemental ingestion stories. Separate from ordinary Spotlight sampling:
 * a slow source never prevents other independently cleared content loading.
 * Only the actual reader's grant reads native original objects. */
export const getViewerIngestionSpotlight = createServerFn({method:'POST'})
  .middleware([requireSupabaseAuth])
  .inputValidator(data=>ingestionFeedIntentSchema.parse(data))
  .handler(async({data,context}):Promise<IngestionSpotlightResult>=>{
    assertFedizenSessionIntent(data.expectedAtlasUserId,context.userId);
    const empty:IngestionSpotlightResult={items:[],moderation:null};
    if(process.env.ATLAS_INGESTION_SPOTLIGHT!=='verified')return empty;
    const [{ownerWitnessEnabled},{sharedFedizenBudgetEnabled}]=await Promise.all([
      import('./fedizen-owner-batch-witness.server'),import('./fedizen-shared-budget.server'),
    ]);
    if(!ownerWitnessEnabled() || !sharedFedizenBudgetEnabled())return empty;
    const {ingestionConfig}=await import('./ingestion-sampler.server');
    const config=ingestionConfig(process.env);
    if(!config || config.owner===context.userId)return {...empty,items:[]};
    const {ingestionConfigDigest,ingestionIndexJournalEnabled,ingestionFollowedFeedEnabled,ingestionFollowedIncrementEnabled}=await import('./ingestion-snapshot.server');
    const followed=data.followed===true,incremental=data.incrementalReceipt!==undefined;
    if(incremental&&!ingestionFollowedIncrementEnabled())return empty;
    const increment=incremental?await import('./ingestion-followed-increment.server'):null;
    const prior=increment?.captureIncrementReceipt(data.incrementalReceipt);
    if(incremental&&!prior)return empty;
    const incrementCurrent=()=>!incremental||!!(increment&&prior&&ingestionFollowedIncrementEnabled()&&increment.incrementReceiptCurrent(prior));
    if(followed&&(!ingestionFollowedFeedEnabled()||!z.string().uuid().safeParse(context.claims.session_id).success))return empty;
    const {selectIngestionCandidates,approvedDiscoverySelection,matchesCurrentDiscoverySelection}=await import('./ingestion-selection.server');
    const selection=data.selection??{kind:'recent'} as const;
    const indexed=ingestionIndexJournalEnabled();
    if(selection.kind!=='recent'&&(!indexed||!approvedDiscoverySelection(selection,config.subscriptions)))return {...empty,coverageLimited:true};
    const configDigest=await ingestionConfigDigest(config);
    const {tokenFor,fedizenGet}=await import('./fedizen.server');
    const connected=await tokenFor(context.userId);
    if(!connected)return {items:[],moderation:null};
    const {ownerPersonalRead}=await import('./owner-personal-read.server');
    // Load metadata finalizer before the owner batch; no new await after
    // the outer witness check to verify optional receipt state.
    const finalize=followed?(await import('./ingestion-followed-issuance.server')).finalizeFollowedReceipt:null;
    const authorized=await ownerPersonalRead<IngestionSpotlightResult>(context.userId, connected, async ()=>{
      const {readDiscoveryOwnerPolicy}=await import('./discovery-owner-policy.server');
      const evidence=await readDiscoveryOwnerPolicy(context.userId,connected);
      if(!evidence || evidence.policy.domainCoverage!=='complete' || !evidence.isCurrent())
        return {items:[],moderation:null,coverageLimited:true};
      if(followed){
        if(!ingestionFollowedFeedEnabled()||!ownerWitnessEnabled()||!sharedFedizenBudgetEnabled())return empty;
        const {readViewerFollowedIngestion}=await import('./ingestion-followed-read.server');
        const current=()=>evidence.isCurrent()&&ingestionFollowedFeedEnabled()&&ownerWitnessEnabled()&&sharedFedizenBudgetEnabled()&&incrementCurrent();
        const result=increment&&prior?await increment.readViewerFollowedIncrement(prior,configDigest,config,context.userId,context.claims.session_id,connected,{policy:evidence.policy,isCurrent:current}):
          await readViewerFollowedIngestion(configDigest,config.subscriptions,context.userId,connected,{policy:evidence.policy,isCurrent:current},{config,session:context.claims.session_id});
        return result&&current()?result.result:{...empty,sourceUnavailable:true};
      }
      const snapshot=await selectIngestionCandidates(configDigest,config.subscriptions,selection);
      if(!snapshot)return {items:[],moderation:null,sourceUnavailable:true};
      if(!evidence.isCurrent()||ingestionIndexJournalEnabled()!==indexed)return empty;
      const {hydrateIngestionCandidates,eligibleIngestionHints,MAX_NEW_HYDRATIONS}=await import('./ingestion-hydration.server');
      const {ingestionSpotlightEntries,rotateIngestionHints}=await import('./ingestion-spotlight');
      const {captureRollingOwnerJournal,completeRollingOwnerJournal,captureIndexedOwnerJournal,completeIndexedOwnerJournal}=await import('./ingestion-owner-journal-runtime.server');
      const hints=rotateIngestionHints(snapshot.candidates,context.userId,Date.now());
      // Both capture and hydration use the same rotated, moderated plan.
      // No viewerRows are supplied here, so only the first three admitted
      // hints can be hydrated. Never query all index/page identities.
      const planned=indexed?eligibleIngestionHints(hints,evidence).slice(0,MAX_NEW_HYDRATIONS):[];
      const indexCapture=indexed?await captureIndexedOwnerJournal(configDigest,context.userId,context.claims.session_id,connected,evidence.policy,planned,evidence.isCurrent,undefined,selection):null;
      const journalCapture=!indexed&&hints.length?await captureRollingOwnerJournal(configDigest,context.userId,context.claims.session_id,connected,evidence.policy,evidence.isCurrent):null;
      if(!evidence.isCurrent())return {items:[],moderation:null};
      const hydrated=await hydrateIngestionCandidates(hints,[],evidence,
        path=>fedizenGet(connected.access_token,path,{background:true,freshProvider:true}));
      const selectedRows=hydrated.rows.filter(row=>matchesCurrentDiscoverySelection(row,selection));
      const items=ingestionSpotlightEntries(selectedRows);
      if(!evidence.isCurrent())return {items:[],moderation:null};
      const ordinary:IngestionSpotlightResult={items,moderation:true,sourceUnavailable:hydrated.unavailable,coverageLimited:snapshot.limited||hydrated.limited};
      // Metadata must be bound to the pre-hydration snapshot and a direct
      // post-hydration check of the same committed revision.
      const result=indexed?await completeIndexedOwnerJournal(indexCapture,ordinary,hydrated.rows,evidence.policy,evidence.isCurrent):
        await completeRollingOwnerJournal(journalCapture,ordinary,hydrated.rows,evidence.policy,evidence.isCurrent);
      if(!evidence.isCurrent())return empty;
      if(ingestionIndexJournalEnabled()!==indexed)return selection.kind==='recent'?ordinary:empty;
      return result;
    });
    // Recheck followed gate after the outer SQL witness postflight as well.
    if(followed&&(!ingestionFollowedFeedEnabled()||!ownerWitnessEnabled()||!sharedFedizenBudgetEnabled()))return empty;
    if(!incrementCurrent()||!authorized.ok)return empty;
    const value=finalize?finalize(authorized.value):authorized.value;
    return incremental&&increment&&prior?increment.finalizeIncrementPage(value,prior):value;
  });

/** A short-lived receipt proves only that these identities were previously
 * emitted by the authorized rolling or indexed read. It is never an access
 * grant. The browser cannot nominate hashes, revision or owner scope. */
export const getViewerIngestionJournal = createServerFn({method:'POST'})
  .middleware([requireSupabaseAuth])
  .inputValidator(data=>ingestionJournalIntentSchema.parse(data))
  .handler(async({data,context}):Promise<OwnerJournalResponse>=>{
    assertFedizenSessionIntent(data.expectedAtlasUserId,context.userId);
    const reset:OwnerJournalResponse={state:'reset'};
    const {ownerJournalKey,scopeForOwnerJournal,ownerJournalKeyMatches}=await import('./ingestion-owner-journal-runtime.server');
    const {verifyOwnerJournalReceipt,projectOwnerJournal,projectIndexedOwnerJournal}=await import('./ingestion-owner-journal.server');
    const {ingestionIndexJournalEnabled,ingestionFollowedFeedEnabled}=await import('./ingestion-snapshot.server');
    const followed=data.followed===true;
    const key=ownerJournalKey();
    // Reject malformed, expired or forged receipts before any provider work.
    if(!key)return reset;
    const proof=verifyOwnerJournalReceipt(key,data.receipt);
    const indexed=ingestionIndexJournalEnabled();
    if(followed){
      if(!proof||proof.v!==3||!proof.identities.length||!ingestionFollowedFeedEnabled()||!z.string().uuid().safeParse(context.claims.session_id).success)return reset;
      const [{ownerWitnessEnabled},{sharedFedizenBudgetEnabled}]=await Promise.all([import('./fedizen-owner-batch-witness.server'),import('./fedizen-shared-budget.server')]);
      if(!ownerWitnessEnabled()||!sharedFedizenBudgetEnabled())return reset;
    }else if(!proof||proof.v===3||(proof.v===2)!==indexed||!proof.identities.length)return reset;
    const {ingestionConfig}=await import('./ingestion-sampler.server');
    const config=ingestionConfig(process.env);
    if(!config||config.owner===context.userId)return reset;
    const selection=data.selection??{kind:'recent'} as const;
    const {approvedDiscoverySelection}=await import('./ingestion-selection.server');
    if(selection.kind!=='recent'&&(!indexed||!approvedDiscoverySelection(selection,config.subscriptions)))return reset;
    const relay=discoverySelectionRelay(selection);
    const {ingestionConfigDigest}=await import('./ingestion-snapshot.server');
    const configDigest=await ingestionConfigDigest(config);
    const {tokenFor}=await import('./fedizen.server');
    const connected=await tokenFor(context.userId);
    if(!connected)return reset;
    const {ownerPersonalRead}=await import('./owner-personal-read.server');
    const authorized=await ownerPersonalRead<OwnerJournalResponse>(context.userId,connected,async()=>{
      const {readDiscoveryOwnerPolicy}=await import('./discovery-owner-policy.server');
      const evidence=await readDiscoveryOwnerPolicy(context.userId,connected);
      if(!evidence||evidence.policy.domainCoverage!=='complete'||!evidence.isCurrent())return reset;
      if(followed){
        const [{ownerWitnessEnabled},{sharedFedizenBudgetEnabled}]=await Promise.all([import('./fedizen-owner-batch-witness.server'),import('./fedizen-shared-budget.server')]);
        const current=()=>evidence.isCurrent()&&ownerJournalKeyMatches(key)&&ingestionFollowedFeedEnabled()&&ownerWitnessEnabled()&&sharedFedizenBudgetEnabled();
        if(!current())return reset;
        const {redeemViewerFollowedReceipt}=await import('./ingestion-followed-redemption.server');
        const result=await redeemViewerFollowedReceipt(data.receipt,context.userId,context.claims.session_id,connected,config,configDigest,{policy:evidence.policy,isCurrent:current});
        return current()?result:reset;
      }
      const scope=await scopeForOwnerJournal(key,context.userId,context.claims.session_id,connected,configDigest,evidence.policy,relay?'index-selection':indexed?'index-recent':'rolling',relay?selection:undefined);
      if(!scope||!evidence.isCurrent())return reset;
      const current=()=>evidence.isCurrent()&&ownerJournalKeyMatches(key)&&ingestionIndexJournalEnabled()===indexed;
      if(indexed){
        const {readIndexedMembership}=await import('./ingestion-index-membership.server');
        return projectIndexedOwnerJournal(key,data.receipt,scope,current,keys=>readIndexedMembership(configDigest,keys,relay?{relay}:{}));
      }
      const {readIngestionJournalAfter}=await import('./ingestion-live-revision.server');
      return projectOwnerJournal(key,data.receipt,scope,current,after=>readIngestionJournalAfter(configDigest,after));
    });
    if(followed){
      const [{ownerWitnessEnabled},{sharedFedizenBudgetEnabled}]=await Promise.all([import('./fedizen-owner-batch-witness.server'),import('./fedizen-shared-budget.server')]);
      if(!ingestionFollowedFeedEnabled()||!ownerWitnessEnabled()||!sharedFedizenBudgetEnabled()||!ownerJournalKeyMatches(key)||proof.expiresAt<=Date.now())return reset;
    }
    return authorized.ok?authorized.value:reset;
  });

/** Two independently expiring receipt windows, one original owner batch.
 * No content, additions, client-nominated identities or provider expansion. */
export const getViewerIngestionJournalBatch=createServerFn({method:'POST'})
  .middleware([requireSupabaseAuth])
  .inputValidator(data=>ingestionJournalBatchIntentSchema.parse(data))
  .handler(async({data,context}):Promise<import('./ingestion-journal-batch').FollowedJournalBatchResponse>=>{
    assertFedizenSessionIntent(data.expectedAtlasUserId,context.userId);
    const reset={state:'reset'} as const;
    const [{ownerJournalKey,ownerJournalKeyMatches},{inspectFollowedReceipts,redeemViewerFollowedReceipts},{ingestionFollowedBatchEnabled,ingestionConfigDigest},{ownerWitnessEnabled},{sharedFedizenBudgetEnabled}]=await Promise.all([
      import('./ingestion-owner-journal-runtime.server'),import('./ingestion-followed-redemption.server'),import('./ingestion-snapshot.server'),import('./fedizen-owner-batch-witness.server'),import('./fedizen-shared-budget.server'),
    ]);
    const key=ownerJournalKey();
    if(!key||!ingestionFollowedBatchEnabled()||!ownerWitnessEnabled()||!sharedFedizenBudgetEnabled()||!z.string().uuid().safeParse(context.claims.session_id).success)return reset;
    const proofs=inspectFollowedReceipts(key,data.receipts);
    if(!proofs||proofs.length!==2)return reset;
    const current=()=>ingestionFollowedBatchEnabled()&&ownerWitnessEnabled()&&sharedFedizenBudgetEnabled()&&ownerJournalKeyMatches(key)&&proofs.every(p=>p.expiresAt>Date.now());
    const {ingestionConfig}=await import('./ingestion-sampler.server');
    const config=ingestionConfig(process.env);
    if(!config||config.owner===context.userId||!current())return reset;
    const digest=await ingestionConfigDigest(config);
    const {tokenFor}=await import('./fedizen.server');
    const grant=await tokenFor(context.userId);
    if(!grant||!current())return reset;
    const {ownerPersonalRead}=await import('./owner-personal-read.server');
    const authorized=await ownerPersonalRead<import('./ingestion-journal-batch').FollowedJournalBatchResponse>(context.userId,grant,async()=>{
      const {readDiscoveryOwnerPolicy}=await import('./discovery-owner-policy.server');
      const evidence=await readDiscoveryOwnerPolicy(context.userId,grant);
      if(!current()||!evidence||evidence.policy.domainCoverage!=='complete'||!evidence.isCurrent())return reset;
      const live=()=>current()&&evidence.isCurrent();
      const result=await redeemViewerFollowedReceipts(data.receipts,context.userId,context.claims.session_id,grant,config,digest,{policy:evidence.policy,isCurrent:live});
      return live()?result:reset;
    });
    return current()&&authorized.ok?authorized.value:reset;
  });

/** First atomic append: one old receipt, one new independently signed page.
 * Both parts must survive the same owner SQL witness before publication. */
export const getViewerIngestionFollowedAppend=createServerFn({method:'POST'})
  .middleware([requireSupabaseAuth])
  .inputValidator(data=>ingestionFollowedAppendIntentSchema.parse(data))
  .handler(async({data,context}):Promise<import('./ingestion-journal-batch').FollowedAppendResponse>=>{
    assertFedizenSessionIntent(data.expectedAtlasUserId,context.userId);
    const reset={state:'reset'} as const;
    const [{captureIncrementReceipt,incrementReceiptCurrent},{readViewerFollowedAppend,finalizeFollowedAppend},{ingestionFollowedAppendEnabled,ingestionConfigDigest},{ownerWitnessEnabled},{sharedFedizenBudgetEnabled}]=await Promise.all([
      import('./ingestion-followed-increment.server'),import('./ingestion-followed-append.server'),import('./ingestion-snapshot.server'),import('./fedizen-owner-batch-witness.server'),import('./fedizen-shared-budget.server'),
    ]);
    if(!ingestionFollowedAppendEnabled()||!ownerWitnessEnabled()||!sharedFedizenBudgetEnabled()||!z.string().uuid().safeParse(context.claims.session_id).success)return reset;
    const prior=captureIncrementReceipt(data.receipt);
    if(!prior)return reset;
    const current=()=>ingestionFollowedAppendEnabled()&&ownerWitnessEnabled()&&sharedFedizenBudgetEnabled()&&incrementReceiptCurrent(prior);
    const {ingestionConfig}=await import('./ingestion-sampler.server');
    const config=ingestionConfig(process.env);
    if(!config||config.owner===context.userId||!current())return reset;
    const digest=await ingestionConfigDigest(config);
    const {tokenFor}=await import('./fedizen.server');
    const grant=await tokenFor(context.userId);
    if(!grant||!current())return reset;
    const {ownerPersonalRead}=await import('./owner-personal-read.server');
    const authorized=await ownerPersonalRead<import('./ingestion-journal-batch').FollowedAppendResponse>(context.userId,grant,async()=>{
      const {readDiscoveryOwnerPolicy}=await import('./discovery-owner-policy.server');
      const evidence=await readDiscoveryOwnerPolicy(context.userId,grant);
      if(!current()||!evidence||evidence.policy.domainCoverage!=='complete'||!evidence.isCurrent())return reset;
      const live=()=>current()&&evidence.isCurrent();
      const result=await readViewerFollowedAppend(prior,digest,config,context.userId,context.claims.session_id,grant,{policy:evidence.policy,isCurrent:live});
      return live()?result:reset;
    });
    return current()&&authorized.ok?finalizeFollowedAppend(prior,authorized.value):reset;
  });
