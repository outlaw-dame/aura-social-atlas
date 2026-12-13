/**
 * Strict, owner-scoped validation of a PROPOSED Fedizen provider-signed
 * Home window. No deployed Fedizen API is assumed. This module does not
 * accept a client-computed ETag, first-page overlap or owner policy counter
 * as proof that an older page remains authorized.
 *
 * The conditional provider query MUST respond for the exact previously
 * issued window, not just an independent feed cursor or matching post IDs.
 * A reuse decision is metadata only: no arbitrary provider "posts" are
 * accepted as trusted body content.
 */
import { z } from 'zod';

const OPAQUE = /^[A-Za-z0-9_~.=-]{16,256}$/;
const HANDLE = /^[A-Za-z0-9_.@%-]{1,320}$/;
const WINDOW = z.string().regex(OPAQUE).max(256);
const REVISION = z.string().regex(OPAQUE).max(256);

export const storedWindowSchema = z.object({
  /** Owner is derived from authenticated server session, not browser input. */
  atlasOwnerId: z.string().uuid(),
  /** Current authenticated Fedizen handle as returned by the owner grant. */
  providerHandle: z.string().regex(HANDLE).max(320),
  /** Exact per-OAuth-consent cache generation stored with the window. */
  grantGeneration: z.string().uuid(),
  feed: z.literal('HOME'),
  /** Bounded cursor for the exact older page (null = initial page). */
  after: z.string().min(1).max(512).regex(/^[A-Za-z0-9_~.=%-]+$/).nullable(),
  scope: z.enum(['WINDOW_ONLY', 'FEED_WIDE']),
  validatedWindow: WINDOW,
  revision: REVISION,
}).strict();
export type StoredProviderWindow = z.infer<typeof storedWindowSchema>;

const providerReply = z.object({
  viewerHomeWindow: z.object({
    status: z.enum(['CURRENT', 'STALE_REVISION', 'INCOMPLETE', 'DENIED']),
    complete: z.boolean(),
    feed: z.literal('HOME'),
    scope: z.enum(['WINDOW_ONLY', 'FEED_WIDE']),
    viewerHandle: z.string().regex(HANDLE).max(320),
    validatedWindow: WINDOW.nullable(),
    revision: REVISION.nullable(),
    unchanged: z.boolean(),
    // Only metadata is requested. A response that secretly includes bodies
    // cannot be treated as a cheap authorization acknowledgment.
  }).strict(),
}).strict();

export type ProviderWindowDecision =
  | { kind: 'reuse'; revision: string; validatedWindow: string }
  | { kind: 'refresh' }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

const canonical = (handle: string) => handle.replace(/^@/, '').toLowerCase();

/**
 * Only CURRENT + complete + unchanged with exact requested scope/window and
 * revision may authorize reuse. A newer revision means REFRESH, never replay
 * an old body. A malformed, incomplete or partial GraphQL response cannot
 * authorize any cached content.
 */
export function decideProviderHomeWindow(
  raw: unknown, expected: StoredProviderWindow,
): ProviderWindowDecision {
  if (!storedWindowSchema.safeParse(expected).success) return { kind: 'unavailable' };
  const parsed = providerReply.safeParse(raw);
  if (!parsed.success) return { kind: 'unavailable' };
  const r = parsed.data.viewerHomeWindow;
  if (canonical(r.viewerHandle) !== canonical(expected.providerHandle)) return { kind: 'denied' };
  if (r.status === 'DENIED') return { kind: 'denied' };
  if (r.status === 'INCOMPLETE' || !r.complete) return { kind: 'unavailable' };
  if (r.status === 'STALE_REVISION') return { kind: 'refresh' };
  if (r.status !== 'CURRENT' ||
      r.validatedWindow !== expected.validatedWindow ||
      r.scope !== expected.scope || !r.revision) return { kind: 'unavailable' };
  if (!r.unchanged || r.revision !== expected.revision) return { kind: 'refresh' };
  return { kind: 'reuse', revision: r.revision, validatedWindow: r.validatedWindow };
}
