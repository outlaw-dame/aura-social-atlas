import {z} from 'zod';
import {discoverySelectionSchema} from './ingestion-discovery-selection';
// Explicit opt-in, mutually exclusive with an individual source selection.
// No source slots, URLs, scope, identity hashes or config from the client.
const intent={expectedAtlasUserId:z.string().uuid(),selection:discoverySelectionSchema.optional(),followed:z.literal(true).optional()};
const exclusive=(v:{selection?:unknown;followed?:true})=>v.followed!==true||v.selection===undefined;
export const ingestionFeedIntentSchema=z.object(intent).strict().refine(exclusive);
export const ingestionJournalIntentSchema=z.object({...intent,receipt:z.string().min(1).max(1024)}).strict().refine(exclusive);
