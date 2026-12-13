/** Explicit optional lane: never fetch while native For You is loading,
 * a device copy is unchecked, another dock tab is active, or the gate is off. */
export function forYouIndexedLaneEligible(input:{enabled:boolean;visible:boolean;nativeReady:boolean;owner:string|undefined;epoch:number|null}):boolean{
  return input.enabled&&input.visible&&input.nativeReady&&!!input.owner&&input.epoch!==null;
}
