import type { FedizenPost } from '../fedizen-feed';

export type Audience = NonNullable<FedizenPost['visibility']> | null;
type Answer = { ok: true; visibility: NonNullable<FedizenPost['visibility']> } | { ok: false };

/**
 * Fedizen's answer to who may see a post that came without an audience (plan.ts audienceUnknown), per reader and post:
 * kept a minute, so translating a conversation, a retry or a second engine doesn't ask again, and asks for the same
 * post at once are one read. Never kept longer: an audience can be narrowed, and the answer must be current. A failed
 * answer (null) isn't kept, so the next try asks Fedizen again.
 */
const audiences = new Map<string, { at: number; v: Promise<Audience> }>();
export const AUDIENCE_MS = 60_000;

export function audienceOf(uid: string, statusId: string, ask: () => Promise<Answer>, now = Date.now()): Promise<Audience> {
  const key = `${uid}\u0000${statusId}`;
  const kept = audiences.get(key);
  if (kept && now - kept.at < AUDIENCE_MS) return kept.v;
  for (const [k, x] of audiences) if (now - x.at >= AUDIENCE_MS) audiences.delete(k);
  const v = ask().then(r => (r.ok ? r.visibility : null), () => null);
  audiences.set(key, { at: now, v });
  void v.then(x => { if (x === null && audiences.get(key)?.v === v) audiences.delete(key); });
  return v;
}

export const _resetAudiences = () => audiences.clear();

/** Public and unlisted posts may go to a translation service; everything else, and no answer, stays on the device. */
export const leavesDevice = (v: Audience) => v === 'public' || v === 'unlisted';
