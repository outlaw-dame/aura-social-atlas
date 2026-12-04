import { bonfireAuthor, type BonfireArticle } from './spotlight';
import { verifiedBonfireArticleSource } from './spotlight-curation';
import type { Voice } from './voices';
import type { VoiceActivityEvidence } from './voice-recency';
import type { FilterablePost } from './content-filter';

export type VerifiedDiscoverySubject = FilterablePost & {
  handle?: string;
  sources: { handle: string; actorUrl: string; id?: string }[];
  sourceComplete: boolean;
};

/** Use the same Bonfire provenance projection as Spotlight; include all
 * verified credited authors, not merely the first displayed byline. */
export function articleDiscoverySubject(a: BonfireArticle): VerifiedDiscoverySubject {
  const verified = verifiedBonfireArticleSource(a, bonfireAuthor(a));
  const sources = (verified.sourceAccounts ?? []).flatMap(s => s.actorUrl ? [{ handle: s.handle, actorUrl: s.actorUrl }] : []);
  for (const author of a.authors ?? []) sources.push({ handle: author.acct, actorUrl: author.url });
  return {
    id: `article:${a.id}`, paragraphs: [a.title, a.summary, ...a.paragraphs].filter(Boolean),
    handle: a.handle, visibility: 'public', sourceComplete: verified.sourceComplete === true,
    sources,
  };
}

/** Activity evidence is acquired during the existing bounded origin read.
 * Never substitute an unverified directory profile URL for a canonical ID. */
export function voiceDiscoverySubject(v: Voice, evidence: VoiceActivityEvidence | null | undefined): VerifiedDiscoverySubject {
  const actorId = evidence?.actorId;
  const handle = v.handle;
  const explicit = typeof handle === 'string' && handle.replace(/^@/, '').split('@').length === 2;
  return {
    id: `voice:${v.id}`, paragraphs: [v.name, v.topic, v.bio].filter(Boolean), handle,
    visibility: 'public', sourceComplete: !!actorId && explicit,
    sources: actorId && explicit ? [{ handle, actorUrl: actorId }] : [],
  };
}
