/** Transport contract only; no Node/server imports at runtime. */
import type {OwnerJournalResponse} from './ingestion-owner-journal.server';
export type FollowedJournalBatchResponse={state:'reset'}|{state:'batch';revision:string;windows:Exclude<OwnerJournalResponse,{state:'reset'}>[]};
