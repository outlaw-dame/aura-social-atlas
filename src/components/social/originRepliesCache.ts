import type { QueryClient } from '@tanstack/react-query';
import {retireDiscoveryJournal,withMemoryOnlyDiscoveryWithdrawal} from './discovery-journal-fence';
import {publishDiscoveryPeerWithdrawal} from './discovery-peer-retirement';

/**
 * After the reader blocks or mutes someone (or a server), the replies read from other servers in an open conversation
 * (useThread: 'origin-replies') were filtered by the old moderation: drop them and read them again, cancelling any
 * read already on its way so an old answer can't bring them back. Only this reader's; other accounts are unaffected.
 */
export async function revokeOriginReplies(qc: QueryClient, userId: string, localMutation=false): Promise<void> {
  if(localMutation)publishDiscoveryPeerWithdrawal(qc,userId);
  const queryKey = ['origin-replies', userId];
  const replies = qc.cancelQueries({ queryKey }).then(() => qc.resetQueries({ queryKey }));
  // Start discovery invalidation immediately, not after a conversation refetch.
  const discovery = revokeDiscoveryModeration(qc, userId);
  await Promise.all([replies, discovery]);
}

/** The reader's complete block and mute lists (useVisibleItems), per Atlas account. */
export const hiddenAccountsKey = (userId: string | undefined) => ['fedizen-hidden-accounts', userId] as const;

/**
 * After a block or mute (of a person or a server) through Atlas: the lists read before it are dropped and read again,
 * cancelling any read already on its way so an old answer can't bring a blocked person back. Lists fed by them show
 * nothing until the new answer arrives (fail closed). Only this reader's; other accounts are unaffected.
 */
export async function revokeHiddenAccounts(qc: QueryClient, userId: string): Promise<void> {
  const queryKey = hiddenAccountsKey(userId);
  await qc.cancelQueries({ queryKey });
  await qc.resetQueries({ queryKey });
}

/** Replayed events are invalidation-only and scoped to the active Atlas owner.
 * Cancel both stale reads before clearing them; never wait for one refetch
 * before withdrawing the other snapshot. */
export async function revokeDiscoveryModeration(qc: QueryClient, userId: string): Promise<void> {
  retireDiscoveryJournal(qc,userId);
  const viewerKey = ['spotlight-viewer', userId] as const;
  const viewer = qc.cancelQueries({ queryKey: viewerKey }).then(() => {
    qc.setQueryData(viewerKey, { items: [], moderation: null });
    qc.setQueriesData({ queryKey: [...viewerKey, 'ingestion'] }, { items: [], moderation: null });
    return qc.invalidateQueries({ queryKey: viewerKey });
  });
  await Promise.all([viewer, revokeHiddenAccounts(qc, userId), withdrawDiscoveryCheckpoint(userId)]);
}

/** A completed disconnect must not depend on a live stream notification.
 * Withdraw every owner discovery target, including future subqueries, without
 * starting new provider reads. Other Atlas owners remain untouched. */
export async function withdrawDiscoveryGrant(qc: QueryClient, userId: string): Promise<void> {
  publishDiscoveryPeerWithdrawal(qc,userId);
  retireDiscoveryJournal(qc,userId);
  const viewerKey = ['spotlight-viewer', userId] as const;
  const targetKey = ['relay-action-target', userId] as const;
  const hiddenKey = hiddenAccountsKey(userId);
  await Promise.all([viewerKey, targetKey, hiddenKey].map(queryKey => qc.cancelQueries({ queryKey })));
  qc.setQueriesData({ queryKey: viewerKey }, { items: [], moderation: null });
  qc.setQueriesData({ queryKey: targetKey }, { post: null, error: 'not-connected' });
  qc.setQueryData(hiddenKey, { state: 'not-connected' });
  await withdrawDiscoveryCheckpoint(userId);
}

async function withdrawDiscoveryCheckpoint(userId:string){
  if(typeof indexedDB==='undefined')return;
  try{const {clearDiscoveryCheckpoint}=await import('@/lib/semantic/discovery-checkpoint-store');await clearDiscoveryCheckpoint(userId);}
  catch{/* Persistent storage is optional; never restore unchecked metadata. */}
}

/** Same-origin tab notifications are withdrawal hints, not provider evidence.
 * Retire only existing owner queries and preserve original read timestamps.
 * No refetch, positive grant state, disk write or rebroadcast on receipt.
 * The initiating mutation already owns shared checkpoint withdrawal. */
export async function withdrawDiscoveryPeer(qc:QueryClient,userId:string,current:()=>boolean):Promise<void>{
  if(!current())return;
  retireDiscoveryJournal(qc,userId);
  const targets=[
    {key:['spotlight-viewer',userId],value:{items:[],moderation:null}},
    {key:['origin-replies',userId],value:{replies:[]}},
    {key:['relay-action-target',userId],value:{post:null,error:'unavailable'}},
    {key:hiddenAccountsKey(userId),value:{state:'unavailable'}},
  ] as const;
  const pending:Promise<unknown>[]=[];
  withMemoryOnlyDiscoveryWithdrawal(qc,userId,()=>{
  for(const target of targets){
    if(!current())break;
    const queryKey=target.key;
    const existing=qc.getQueryCache().findAll({queryKey}).map(q=>({key:q.queryKey,at:q.state.dataUpdatedAt}));
    // Cancellation without revert prevents the old body from resurfacing.
    pending.push(qc.cancelQueries({queryKey},{revert:false}));
    for(const q of existing){
      if(!current())break;
      if(qc.getQueryState(q.key))qc.setQueryData(q.key,target.value,{updatedAt:q.at||Date.now()});
    }
    if(current())pending.push(qc.invalidateQueries({queryKey,refetchType:'none'},{cancelRefetch:false}));
  }
  });
  await Promise.allSettled(pending);
}
