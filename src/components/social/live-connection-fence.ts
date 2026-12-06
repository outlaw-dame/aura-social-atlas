/** A connection may publish events or clean up state only while it still
 * owns the effect's exact controller and current session. Aborted and
 * superseded signals cannot affect a replacement, even if close is late. */
export function currentLiveConnection(signal:AbortSignal,controller:AbortController|null,stopped:boolean,sessionCurrent:boolean):boolean{
  return !stopped&&!signal.aborted&&controller?.signal===signal&&sessionCurrent;
}
