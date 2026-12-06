import {z} from 'zod';
import {FEDIBUZZ_HOST,tagRelay} from './fedibuzz';
/** Public topic intent, not a provider URL, follow mutation or candidate list. */
export const discoverySelectionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('recent')}).strict(),
  z.object({kind:z.literal('tag'),tag:z.string().regex(/^[a-z0-9_]{1,100}$/)}).strict(),
  z.object({kind:z.literal('instance'),host:z.string().max(253).refine(v=>v.split('.').length>=2&&v.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)))}).strict(),
]);
export type DiscoverySelection=z.infer<typeof discoverySelectionSchema>;
export function canonicalDiscoverySelection(value:unknown):DiscoverySelection|null{
  const parsed=discoverySelectionSchema.safeParse(value);return parsed.success?parsed.data:null;
}
export function discoverySelectionRelay(selection:DiscoverySelection):string|null{
  if(selection.kind==='recent')return null;
  if(selection.kind==='tag')return tagRelay(selection.tag)?.actor??null;
  return 'https://'+FEDIBUZZ_HOST+'/instance/'+selection.host;
}
export const discoverySelectionKey=(selection:DiscoverySelection)=>selection.kind==='recent'?'recent':selection.kind==='tag'?'tag:'+selection.tag:'instance:'+selection.host;
