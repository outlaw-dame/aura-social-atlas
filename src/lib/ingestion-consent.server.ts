import { FEDIZEN_API_SCOPE, fullAcct } from './fedizen-feed';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Env = Record<string,string|undefined>;
export type IngestionConsent = { kind: 'ordinary' } | { kind: 'invalid' } | { kind: 'read-only'; handle: string };

/** Server-owned configuration, never a scope or handle supplied by the browser.
 * Ordinary users retain their existing OAuth scope and connection path. */
export function ingestionConsentFor(owner: string, env: Env): IngestionConsent {
  if (env.ATLAS_INGESTION_CONSENT !== 'enabled' || owner !== env.ATLAS_INGESTION_OWNER_ID)
    return {kind:'ordinary'};
  const handle=env.ATLAS_INGESTION_HANDLE??'';
  if (!UUID.test(owner) || handle!==fullAcct(handle) || !handle.endsWith('@fedizen.net'))
    return {kind:'invalid'};
  return {kind:'read-only',handle};
}
export function requestedIngestionScope(consent: IngestionConsent): string | null {
  return consent.kind==='invalid' ? null : consent.kind==='read-only' ? 'read' : FEDIZEN_API_SCOPE;
}

/** An explicit provider scope is required. Existing token parsing treats an
 * omitted scope as broad read/write/follow, which is rejected here. */
export function ingestionConsentMatches(consent: IngestionConsent, handle: string, scope: string): boolean {
  if (consent.kind==='ordinary') return true;
  if (consent.kind==='invalid') return false;
  const scopes=scope.trim().split(/\s+/);
  return fullAcct(handle)===consent.handle && scopes.includes('read') &&
    scopes.every(s=>s==='read'||/^read:[a-z_]+$/.test(s));
}
