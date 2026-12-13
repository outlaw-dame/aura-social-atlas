/** Transport contract only; no Node/server imports at runtime. */
import type {OwnerJournalResponse} from './ingestion-owner-journal.server';
export type FollowedJournalBatchResponse={state:'reset'}|{state:'batch';revision:string;windows:Exclude<OwnerJournalResponse,{state:'reset'}>[]};

import type {IngestionSpotlightResult} from './ingestion-spotlight';
export type FollowedAppendResponse={state:'reset'}|{state:'append';revision:string;withdrawal:Extract<OwnerJournalResponse,{state:'delta'}>;addition:IngestionSpotlightResult};
