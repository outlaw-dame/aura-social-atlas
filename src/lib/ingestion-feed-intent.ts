import {z} from 'zod';
import {discoverySelectionSchema} from './ingestion-discovery-selection';
// Explicit opt-in, mutually exclusive with an individual source selection.
// No source slots, URLs, scope, identity hashes or config from the client.
const intent={expectedAtlasUserId:z.string().uuid(),selection:discoverySelectionSchema.optional(),followed:z.literal(true).optional()};
const exclusive=(v:{selection?:unknown;followed?:true})=>v.followed!==true||v.selection===undefined;
export const ingestionFeedIntentSchema=z.object({...intent,incrementalReceipt:z.string().min(1).max(1024).optional()}).strict().refine(exclusive).refine(v=>v.incrementalReceipt===undefined||v.followed===true);
export const ingestionJournalIntentSchema=z.object({...intent,receipt:z.string().min(1).max(1024)}).strict().refine(exclusive);

/** Separate bounded batch intent; no client identities or revision claims. */
export const ingestionJournalBatchIntentSchema=z.object({expectedAtlasUserId:z.string().uuid(),followed:z.literal(true),receipts:z.tuple([z.string().min(1).max(1024),z.string().min(1).max(1024)])}).strict().refine(v=>v.receipts[0]!==v.receipts[1]);

export const ingestionFollowedAppendIntentSchema=z.object({expectedAtlasUserId:z.string().uuid(),followed:z.literal(true),receipt:z.string().min(1).max(1024)}).strict();
