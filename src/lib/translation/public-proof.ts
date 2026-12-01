/**
 * A privacy-preserving binding between a card's translation payload and the
 * currently readable Fedizen Status. A missing visibility field is NOT public.
 * A caller may use external translation only when the provider has explicitly
 * returned public/unlisted visibility for THIS ID and exactly THIS payload.
 *
 * No post text is sent in the verification request: only the authenticated
 * status ID and an irreversible SHA-256 digest of the HTML translation units.
 */
import type { FedizenPost } from '../fedizen-feed';
import { canLeaveDevice } from './plan';
import { translationJob } from './segments';

export type PublicTranslationProof = 'verified' | 'not-public' | 'unverified' | 'changed';
export const PUBLIC_PROOF_LIMIT = 20_000;
export const PUBLIC_PROOF_UNITS = 64;

export async function translationPayloadDigest(texts: readonly string[]): Promise<string | null> {
  if (texts.length < 1 || texts.length > PUBLIC_PROOF_UNITS ||
    texts.some(t => typeof t !== 'string' || t.length > PUBLIC_PROOF_LIMIT) ||
    texts.reduce((n, t) => n + t.length, 0) > PUBLIC_PROOF_LIMIT) return null;
  const bytes = new TextEncoder().encode('atlas-public-translation:v1\0' + JSON.stringify(texts));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('');
}

/** Compare exact translated units, including CW, links, poll titles and alt.
 * Matching only paragraphs would allow unmatched private details to escape
 * through rich blocks or media descriptions. */
export async function proveCurrentPublicTranslation(
  providerPost: FedizenPost | null | undefined,
  statusId: string,
  digest: string,
): Promise<PublicTranslationProof> {
  if (!providerPost || providerPost.tombstone ||
      providerPost.statusId !== statusId) return 'unverified';
  if (providerPost.visibility === undefined) return 'unverified';
  if (!canLeaveDevice(providerPost)) return 'not-public';
  const current = await translationPayloadDigest(translationJob(providerPost, 'html').texts);
  return current && current === digest ? 'verified' : 'changed';
}
