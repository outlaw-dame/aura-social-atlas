import { relayFromAcct, verifiedRelayAccountId, tagRelay, FEDIBUZZ_HOST } from './fedibuzz';
import { INGESTION_MAX_ROWS } from './ingestion-progress';
import { validRelayActionCandidate, type RelayActionCandidate } from './relay-action-target';

export type IngestionCandidate = RelayActionCandidate & { statusId: string; observedAt: string };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const localId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
export const MAX_INGESTION_PAGE = INGESTION_MAX_ROWS;

/** No content, personal engagement state, or grant is copied from the ingestion
 * account. These are lookup hints only, never authorization to publish.
 * The configured subscription set comes from the operator, not the timeline. */
export function ingestionCandidates(rows: unknown, subscriptions: ReadonlySet<string>, observedAt: string): IngestionCandidate[] {
  if (!Array.isArray(rows) || rows.length > MAX_INGESTION_PAGE || !Number.isFinite(Date.parse(observedAt))) return [];
  const candidates = new Map<string, IngestionCandidate>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    if (!record(row) || row.visibility !== 'public' || !record(row.account) || !record(row.reblog)) continue;
    const outer = row.account;
    if (typeof outer.acct !== 'string') continue;
    const relayed = relayFromAcct(outer.acct);
    if (!relayed || relayed.kind === 'language') continue;
    const relay = relayed.kind === 'tag' ? tagRelay(relayed.value) :
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(relayed.value) ?
        { key: relayed.value, acct: 'instance-' + relayed.value + '@' + FEDIBUZZ_HOST, actor: 'https://' + FEDIBUZZ_HOST + '/instance/' + relayed.value } : null;
    if (!relay || !subscriptions.has(relay.actor) || !verifiedRelayAccountId(outer, relay)) continue;
    const post = row.reblog;
    if (post.visibility !== 'public' || post.reblog || post.quote || !localId(post.id) || !record(post.account)) continue;
    const author = post.account;
    if (!localId(author.id) || typeof author.acct !== 'string' || typeof author.uri !== 'string' || typeof post.uri !== 'string') continue;
    if (relayFromAcct(author.acct)) continue;
    const candidate = { objectId: post.uri, actorId: author.uri, handle: author.acct, statusId: post.id, observedAt };
    if (candidate.objectId.length > 2048 || candidate.actorId.length > 2048 || candidate.handle.length > 320 || !validRelayActionCandidate(candidate)) continue;
    const previous = candidates.get(candidate.objectId);
    if (previous && (previous.statusId !== candidate.statusId || previous.actorId !== candidate.actorId || previous.handle.toLowerCase() !== candidate.handle.toLowerCase())) {
      ambiguous.add(candidate.objectId);
    }
    if (!previous) candidates.set(candidate.objectId, candidate);
  }
  return [...candidates.values()].filter(c => !ambiguous.has(c.objectId));
}
