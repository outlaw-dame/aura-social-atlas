/** A connection may publish events or clean up state only while it still
 * owns the effect's exact controller and current session. Aborted and
 * superseded signals cannot affect a replacement, even if close is late. */
export function currentLiveConnection(signal:AbortSignal,controller:AbortController|null,stopped:boolean,sessionCurrent:boolean):boolean{
  return !stopped&&!signal.aborted&&controller?.signal===signal&&sessionCurrent;
}

/** Only explicitly temporary server outcomes permit automatic reconnect.
 * Unknown, expired and not-connected remain stopped; reconnect always
 * uses the existing authenticated handshake, never cached authorization. */
export function liveOffRetryable(reason:unknown):boolean{
 return reason==='unavailable'||reason==='authorization-unverified';
}
export function nextLiveRetryDelay(ms:number):number{
 return Number.isFinite(ms)&&ms>=2000?Math.min(60_000,ms*2):2000;
}
