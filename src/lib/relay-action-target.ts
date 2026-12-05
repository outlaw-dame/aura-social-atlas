import { isPublicHttpsUrl, parseHandle } from './article-author';
import { compileDiscoveryModeration, type SpotlightModeration } from './spotlight-curation';

export type RelayActionCandidate = { objectId: string; actorId: string; handle: string };
const localId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Browser fields are candidate identifiers only, never action authority.
 * Explicit same-host identity only until provider alias support is verified. */
export function validRelayActionCandidate(c: RelayActionCandidate): boolean {
  if (!isPublicHttpsUrl(c.objectId) || !isPublicHttpsUrl(c.actorId)) return false;
  const acct = parseHandle(c.handle);
  if (!acct) return false;
  const host = acct.slice(acct.lastIndexOf('@') + 1);
  const actor = new URL(c.actorId), object = new URL(c.objectId);
  return !actor.hash && !object.hash && actor.hostname === host && object.hostname === host;
}

/** Select an exact public original with a canonical actor ID, not a link,
 * boost, quote wrapper, guessed profile URL or browser-provided status ID. */
export function verifiedRelayActionTarget(hits: unknown, c: RelayActionCandidate, policy: SpotlightModeration): Record<string, unknown> | null {
  if (!validRelayActionCandidate(c) || policy.domainCoverage !== 'complete' || !Array.isArray(hits) || hits.length > 20) return null;
  const matches = hits.filter(s => record(s) && s.uri === c.objectId);
  if (matches.length !== 1) return null;
  const s = matches[0];
  if (!record(s) || !localId(s.id) || s.visibility !== 'public' || s.reblog || s.quote || !record(s.account)) return null;
  const a = s.account;
  if (!localId(a.id) || a.uri !== c.actorId || typeof a.acct !== 'string') return null;
  const handle = parseHandle(a.acct);
  if (!handle || handle.toLowerCase() !== parseHandle(c.handle)?.toLowerCase()) return null;
  const allows = compileDiscoveryModeration(policy);
  if (!allows.allowsSources([{ id: a.id, handle, actorUrl: c.actorId }], true)) return null;
  return s;
}
